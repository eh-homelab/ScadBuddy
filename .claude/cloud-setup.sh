#!/usr/bin/env bash
# cloud-setup.sh: gives a fresh Claude Code cloud session what the commands in the
# areas' CLAUDE.md files need. .claude/settings.json runs it when a session starts or
# resumes. A thread of a Claude project runs no hooks from a repo, so there CLAUDE.md
# says to run it by hand:
# https://code.claude.com/docs/en/claude-projects#what-threads-pick-up-from-your-repositories
#
# It does nothing unless CLAUDE_CODE_REMOTE is `true`, which only a cloud session sets.
# Your own machine is not touched (cloud-setup.test.sh checks it).
#
# It holds no version. The Temporal CLI, kustomize (each with its sha256) and Node's
# major come from ci.yml, Rust from workers/rust/rust-toolchain.toml, Go from go.work,
# and every package from its lockfile.
#
# It is safe to run again: each step first checks whether its work is done. It exits 0
# when a step fails too (cloud-setup.test.sh checks it), because only then does Claude
# Code show a hook's output to Claude: the step is named there, and the session starts.
#
#   cloud-setup.sh          set the session up
#   cloud-setup.sh --pins   print what ci.yml pins (name version sha256) and stop
#
# shellcheck disable=SC2329 # `step` calls the functions by name
set -uo pipefail
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd) || exit 0

# pinned <regex with one group>: the one value ci.yml's lines give. Two different
# values, or none, is a failure: never a guess.
pinned() {
  local found
  found=$(sed -nE "s#^.*$1.*\$#\\1#p" "$root/.github/workflows/ci.yml" | sort -u)
  [ -n "$found" ] && [ "$(wc -l <<<"$found")" -eq 1 ] && printf '%s' "$found"
}
pins() {
  local v sha rc=0
  if v=$(pinned ' KUSTOMIZE_VERSION: (v[0-9.]+)$') && sha=$(pinned ' KUSTOMIZE_SHA256: ([0-9a-f]{64})$'); then
    echo "kustomize $v $sha"
  else rc=1; fi
  if v=$(pinned ' TEMPORAL_CLI_VERSION: ([0-9.]+)$') && sha=$(pinned ' TEMPORAL_CLI_SHA256: ([0-9a-f]{64})$'); then
    echo "temporal $v $sha"
  else rc=1; fi
  return "$rc"
}

if [ "${1:-}" = --pins ]; then pins; exit; fi
[ "${CLAUDE_CODE_REMOTE:-}" = true ] || exit 0

if [ "$(uname -sm)" != "Linux x86_64" ]; then
  echo "ScadBuddy cloud setup: only Linux on x86_64 is supported, this is $(uname -sm). Nothing was installed."
  exit 0
fi
cd "$root" || exit 0
tools=$HOME/.local/share/scadbuddy-tools
bin=$HOME/.local/bin
tmp=$(mktemp -d) || { echo "ScadBuddy cloud setup: mktemp failed, nothing was installed"; exit 0; }
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tools" "$bin"

# What commands need in their environment. Written to the file Claude Code reads
# before each command, or printed when there is none (a run by hand).
exports=()
path=
case ":$PATH:" in *":$bin:"*) ;; *) path=$bin: ;; esac

# The Node that ci.yml names. A cloud machine has it in /opt beside its default, an
# older one.
opt=${SCADBUDDY_CLOUD_SETUP_OPT:-/opt}
if ! major=$(pinned ' node-version: "([0-9]+)"$'); then
  echo "node" >>"$tmp/failed"
  echo "ci.yml does not name one node-version" >"$tmp/node.log"
elif [ -x "$opt/node$major/bin/node" ]; then
  path=$opt/node$major/bin:$path
  # The steps below run pnpm, which takes its Node from PATH.
  PATH=$opt/node$major/bin:$PATH
elif [[ "$(node --version 2>/dev/null)" != v"$major".* ]]; then
  echo "node" >>"$tmp/failed"
  echo "neither $opt/node$major/bin/node nor the node on PATH is Node $major" >"$tmp/node.log"
fi
[ -z "$path" ] || exports+=("export PATH=\"$path\$PATH\"")

# settings.json gives the hook 600 seconds, and a hook that runs over loses its output.
# So everything that uses the network stops in time for the summary.
limit=${SCADBUDDY_CLOUD_SETUP_LIMIT:-500}
in_time() {
  local left=$((limit - SECONDS))
  timeout -k 5 "$((left > 0 ? left : 1))" "$@"
}

# release <name> <version> <sha256> <url>: each version has a directory of its own and a
# link in $bin, so a new pin installs beside the old one and the link moves to it.
release() {
  local name=$1 dir=$tools/$1-$2 sha=$3 url=$4 work=$tmp/$1
  if [ ! -x "$dir/$name" ]; then
    mkdir -p "$work" &&
      in_time curl -fsSL --retry 3 --retry-all-errors --connect-timeout 20 -o "$work/download" "$url" &&
      echo "$sha  $work/download" | sha256sum -c - &&
      tar -xzf "$work/download" -C "$work" "$name" &&
      # Copied under another name first, so a run that is cut off leaves no half file.
      mkdir -p "$dir" && cp "$work/$name" "$dir/.new.$$" && chmod 755 "$dir/.new.$$" &&
      mv "$dir/.new.$$" "$dir/$name" || return 1
  fi
  ln -sfn "$dir/$name" "$bin/$name"
}

# The Rust workers build with protoc, and bambuddy-fs's mount tests use fusermount3.
ubuntu_packages() {
  if command -v protoc && command -v fusermount3; then return; fi
  # A source of the machine that fails is no reason to stop: the install tells.
  in_time apt-get update -qq
  in_time env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends protobuf-compiler fuse3
}

# A go.work that asks for a newer Go than the machine's makes `go` download it.
go_toolchain() { in_time go version; }

# rustup reads the channel and the components from rust-toolchain.toml.
rust_toolchain() {
  cd workers/rust || return 1
  if RUSTUP_AUTO_INSTALL=0 cargo fmt --version && RUSTUP_AUTO_INSTALL=0 cargo clippy --version; then return; fi
  in_time rustup toolchain install
}
rust_crates() {
  cd workers/rust || return 1
  local target=x86_64-unknown-linux-gnu
  # rustup would download a missing toolchain for the offline look too, with no time limit.
  RUSTUP_AUTO_INSTALL=0 cargo fetch --locked --offline --target "$target" ||
    in_time cargo fetch --locked --target "$target"
}

python_packages() { cd "$1" && in_time uv sync --frozen; }
# CI answers pnpm's questions too: without a terminal it would stop at one.
node_packages() { cd "$1" && in_time env CI=true pnpm install --frozen-lockfile; }

# Each step's output goes to a file, and is shown only when the step fails.
step() {
  local name=$1
  shift
  if ! ("$@") >"$tmp/$name.log" 2>&1; then echo "$name" >>"$tmp/failed"; fi
}

pins >"$tmp/pins" || echo "pins-in-ci.yml" >>"$tmp/failed"
gh=https://github.com
while read -r name version sha; do
  case "$name" in
    kustomize) step "$name" release "$name" "$version" "$sha" \
      "$gh/kubernetes-sigs/kustomize/releases/download/kustomize%2F$version/kustomize_${version}_linux_amd64.tar.gz" & ;;
    temporal) step "$name" release "$name" "$version" "$sha" \
      "$gh/temporalio/cli/releases/download/v$version/temporal_cli_${version}_linux_amd64.tar.gz" & ;;
  esac
done <"$tmp/pins"
step ubuntu-packages ubuntu_packages &
step go go_toolchain &
{ step rust rust_toolchain; step rust-crates rust_crates; } &
for area in backend agent-durable; do step "$area-packages" python_packages "$area" & done
# One after the other: the first makes pnpm fetch the version package.json names.
{ for area in frontend agent; do step "$area-packages" node_packages "$area"; done; } &
wait

# Only when it is there: the tests that start a dev server skip without the variable, and
# fail when it names a file that is missing.
if [ -x "$bin/temporal" ]; then exports+=("export SCADBUDDY_TEST_TEMPORAL_DEV_SERVER=\"$bin/temporal\""); fi

if [ -n "${CLAUDE_ENV_FILE:-}" ]; then
  for line in ${exports[@]+"${exports[@]}"}; do
    grep -qxF "$line" "$CLAUDE_ENV_FILE" 2>/dev/null || echo "$line" >>"$CLAUDE_ENV_FILE"
  done
  exports=()
fi

if [ -s "$tmp/failed" ]; then
  mapfile -t failed < <(sort "$tmp/failed")
  echo "ScadBuddy cloud setup is NOT complete. Failed: ${failed[*]}."
  echo "Tell the user. Run .claude/cloud-setup.sh again to retry only what is missing."
  for name in "${failed[@]}"; do
    [ -s "$tmp/$name.log" ] && { echo "--- $name"; tail -n 3 "$tmp/$name.log"; }
  done
else
  echo "ScadBuddy cloud setup: ready (Python, Node, Go and Rust packages, the Temporal CLI, kustomize, protoc). CLAUDE.md, \"Cloud sessions\", says what it leaves out."
fi
if [ "${#exports[@]}" -gt 0 ]; then
  echo "Put this in front of each command:"
  printf '%s\n' "${exports[@]}"
fi
exit 0
