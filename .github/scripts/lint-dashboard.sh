#!/usr/bin/env bash
#
# Lint ScadBuddy's Grafana dashboards, deploy/grafana/*.json (spec
# docs/superpowers/specs/2026-10-01-distributed-tracing-design.md §7, #988).
# Used by the `lint` job in ci.yml; runs the same locally:
#
#   KUSTOMIZE=/path/to/kustomize .github/scripts/lint-dashboard.sh [repo-root]
#
# Checks, each problem printed as `<file>: <problem>`, for every dashboard
# deploy/grafana/<name>.json (scadbuddy.json, the overview, among them):
#
#   - it is JSON, its uid is `<name>` (so scadbuddy.json keeps uid `scadbuddy`,
#     and no two dashboards share one), and its panel ids are unique
#   - it declares the datasource variables DS_PROMETHEUS (type prometheus) and
#     DS_TEMPO (type tempo, defaulting to uid `tempo`, clusters#1596 Phase 4)
#   - every panel, every target and every query variable names its datasource
#     by one of those variables, never by a hard-coded uid; a TraceQL target
#     uses ${DS_TEMPO}, and a PromQL target or a query variable
#     ${DS_PROMETHEUS}, so a missing Tempo empties the trace panels only
#   - every target is TraceQL (queryType `traceql`) or PromQL (has `expr`);
#     anything else, a Tempo `traceqlSearch` target included, is rejected as an
#     unsupported target kind, since the checks below would not see it
#   - every `scadbuddy_*` series a query reads is one backend/scadbuddy/core/
#     metrics.py exposes, or a camera process module (backend/scadbuddy/camera/
#     *.py, #7328), by its constructor of backend/scadbuddy/core/instruments.py: a
#     Gauge or an ObservedGauge as its name, a Counter as `<name>_total`, a Histogram
#     as `<name>_bucket`/`_sum`/`_count`, so a `_total` on a gauge or a bare counter
#     is an error, not an empty panel
#   - or one of scadbuddy-core's AMS gauges (#9261) or fleet upload gauges (#9617), which
#     this lint lists with their labels, since Go declares them
#   - every `fleetd_*` series is one of fleetd's (tools/go/fleetd/telemetry.go) that this
#     lint lists with its labels, for the same reason
#   - every `temporal_*` series is one of the Temporal SDK's that this lint lists
#     with its labels (#3788, #9385): the SDK declares them in its Rust core
#   - every `http_server_*` series is one of scadbuddy-core's OpenTelemetry HTTP server
#     series that this lint lists with its labels (#8208): Go's otelhttp declares them,
#     out of this lint's reach
#   - every label a PromQL target's `by (...)`/`without (...)` or `{{label}}` legend
#     names is one a series in that query declares in its constructor's label list
#     (`le` comes with a `_bucket`), or one the push's resource gives (instance, job)
#   - every TraceQL query names exactly one ScadBuddy `resource.service.name`
#     (spec §3; a query spanning services is rejected, so each span name is
#     checked against the service that says it), and every span `name="…"` in
#     it is one that service emits; `name=~`, `name!~` and `name!=` are
#     rejected, since this lint cannot check them. A span the code names at run
#     time (a FastAPI server span, `bambuddy.<operation>`, `agent.tool/<name>`,
#     Temporal's interceptor spans) is matched by its attributes instead, which
#     this lint does not check. Emitted means, for a worker
#     (scadbuddy-render, scadbuddy-print or scadbuddy-projects, each named for
#     its Deployment, #2292), `render.<RenderStage>` or a literal passed to
#     `span(`/`detached_span(` under backend/scadbuddy/render/ (not submit.py),
#     workflows/ or worker.py; for scadbuddy-api, such a literal anywhere else
#     in backend/scadbuddy (render/submit.py included: render.submit,
#     render.reconcile). `openscad.export` is allowed on both, since the API
#     runs openscad too (schema and parameter checks). The in-process worker
#     mode (a dev setting) would put worker spans on the API; it is not modelled.
#     For
#     scadbuddy-agent and scadbuddy-web, a literal passed to a tracer call
#     (`startSpan(`, `startActiveSpan(`, `withSpan(`, `traceAction(`) or
#     assigned to a `*_SPAN` constant (the agent's `TURN_SPAN = 'agent.turn'`)
#     in a non-test source file under agent/src or frontend/src: files named
#     `*.test.*` and the `test`, `mocks` and `e2e` directories are excluded,
#     so a name that only a fixture or log line quotes does not count. That
#     search runs once the service's tracing module (agent/src/telemetry/setup.ts,
#     frontend/src/lib/tracing.ts) exists, and is noted as unchecked until then
#   - deploy/grafana holds only kustomization.yaml and `[a-z0-9-]+.json`
#     regular files, the names deploy.reusable.yml vendors into clusters
#     (eh-homelab/clusters#3734)
#   - `kustomize build deploy/grafana` succeeds and yields one ConfigMap per
#     dashboard and nothing else: `<name>-dashboard` in `cattle-dashboards`,
#     labelled `grafana_dashboard: "1"`, whose one file `<name>.json` is the
#     dashboard above
#
# $KUSTOMIZE names the binary (default `kustomize` on PATH); CI points it at
# the pinned release its own step installed. Needs jq, mikefarah yq v4 and python3.
# Exit status 1 if there was any problem, 2 on a usage error.
set -euo pipefail

if [ "$#" -gt 1 ]; then
  echo "usage: $0 [repo-root]" >&2
  exit 2
fi
root="${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
if [ ! -d "$root" ]; then
  echo "usage: $0 [repo-root]: $root is not a directory" >&2
  exit 2
fi
kustomize="${KUSTOMIZE:-kustomize}"

metrics_py="$root/backend/scadbuddy/core/metrics.py"
# The camera processes declare their series beside their code (#7328).
mapfile -t camera_py < <(find "$root/backend/scadbuddy/camera" -maxdepth 1 -name '*.py' 2>/dev/null | sort)
problems=0
problem() {
  printf '%s: %s\n' "$1" "$2"
  problems=$((problems + 1))
}

# clusters vendors this directory and the deploy copies only these names
# (eh-homelab/clusters#3734); it rejects anything else, so it fails here first.
while IFS= read -r -d '' entry; do
  name=${entry##*/}
  if [ -L "$entry" ] || [ ! -f "$entry" ]; then
    problem "deploy/grafana/$name" "is not a regular file; the deploy vendors only kustomization.yaml and [a-z0-9-]+.json files"
  elif ! [[ "$name" =~ ^(kustomization\.yaml|[a-z0-9-]+\.json)$ ]]; then
    problem "deploy/grafana/$name" "is not kustomization.yaml or a [a-z0-9-]+.json dashboard, so the deploy cannot vendor it"
  fi
done < <(find "$root/deploy/grafana" -mindepth 1 -maxdepth 1 -print0)

# Every dashboard, by its path from the repo root.
mapfile -t dashboards < <(find "$root/deploy/grafana" -maxdepth 1 -name '*.json' -printf 'deploy/grafana/%f\n' | sort)
if [ "${#dashboards[@]}" -eq 0 ]; then
  problem deploy/grafana "no dashboard (*.json) found"
  exit 1
fi
invalid=false
for rel in "${dashboards[@]}"; do
  if ! jq -e . "$root/$rel" > /dev/null 2>&1; then
    problem "$rel" "missing or not valid JSON"
    invalid=true
  fi
done
$invalid && exit 1

# Every panel, a row's collapsed children included.
panels='def panels: .panels[]? | (., .panels[]?);'

# Prometheus series against the registry in core/metrics.py and the camera
# modules' declarations: the names each
# declaration exposes, by its constructor, one `<series> <label>...` line each
# (the labels it declares, a list or tuple, positional or `labelnames=`). Read
# as Python rather than split on text, so how a declaration passes its registry
# cannot merge it with the next one (#1190, #1233).
exposed=$(python3 - "$metrics_py" "${camera_py[@]}" <<'PY'
import ast, sys

suffixes = {
    "Gauge": lambda n: [n],
    "Counter": lambda n: [n.removesuffix("_total") + "_total"],
    "Histogram": lambda n: [n + "_bucket le", n + "_sum", n + "_count"],
    # A gauge read as it is collected (the camera edge's viewers, #7330).
    "ObservedGauge": lambda n: [n],
}
def declarations(tree):
    consts = {}  # module-level NAME = "literal", for a family named by a constant
    for node in tree.body:
        target = node.target if isinstance(node, ast.AnnAssign) else (
            node.targets[0] if isinstance(node, ast.Assign) and len(node.targets) == 1 else None
        )
        if (
            isinstance(target, ast.Name)
            and isinstance(getattr(node, "value", None), ast.Constant)
            and isinstance(node.value.value, str)
        ):
            consts[target.id] = node.value.value
    # FILAMENT_SERIES: a table of (name, help, labels), each a Gauge family (#6785).
    for node in ast.walk(tree):
        target = node.target if isinstance(node, ast.AnnAssign) else (
            node.targets[0] if isinstance(node, ast.Assign) and len(node.targets) == 1 else None
        )
        if not (isinstance(target, ast.Name) and target.id == "FILAMENT_SERIES"):
            continue
        if not isinstance(node.value, (ast.Tuple, ast.List)):
            continue
        for row in node.value.elts:
            if not (
                isinstance(row, (ast.Tuple, ast.List))
                and len(row.elts) == 3
                and isinstance(row.elts[0], ast.Constant)
                and str(row.elts[0].value).startswith("scadbuddy_")
            ):
                yield "MALFORMED_ROW line %d" % row.lineno
                continue
            name, _, labels = row.elts
            if not (
                isinstance(labels, (ast.Tuple, ast.List))
                and all(
                    isinstance(e, ast.Constant) and isinstance(e.value, str) for e in labels.elts
                )
            ):
                yield "MALFORMED_ROW line %d" % row.lineno
                continue
            yield " ".join([name.value, *(e.value for e in labels.elts)])
    for call in ast.walk(tree):
        if not isinstance(call, ast.Call):
            continue
        kind = getattr(call.func, "id", getattr(call.func, "attr", None))
        if kind not in suffixes or not call.args:
            continue
        name = call.args[0]
        if isinstance(name, ast.Name) and name.id in consts:
            name = ast.Constant(consts[name.id])
        if not (isinstance(name, ast.Constant) and str(name.value).startswith("scadbuddy_")):
            continue
        labels = call.args[2] if len(call.args) > 2 else None
        labels = next((k.value for k in call.keywords if k.arg == "labelnames"), labels)
        names = []
        if isinstance(labels, (ast.List, ast.Tuple)):
            names = [e.value for e in labels.elts if isinstance(e, ast.Constant)]
        for series in suffixes[kind](name.value):
            series, *extra = series.split()
            yield " ".join([series, *names, *extra])
# core/metrics.py first, then each camera module. core/metrics.py with no
# declaration is a problem of its own (#1211), whatever the camera modules declare.
for i, path in enumerate(sys.argv[1:]):
    found = list(declarations(ast.parse(open(path).read())))
    if i == 0 and not any(not line.startswith("MALFORMED_ROW ") for line in found):
        print("NO_CORE_DECLARATIONS")
    if found:
        print("\n".join(found))
PY
) || exposed=""
# A FILAMENT_SERIES row the parse above could not read is an error, never skipped.
while IFS= read -r bad; do
  problem "backend/scadbuddy/core/metrics.py" \
    "FILAMENT_SERIES row at ${bad#MALFORMED_ROW } is not a (\"scadbuddy_...\", help, (\"label\", ...)) tuple"
done < <(grep '^MALFORMED_ROW ' <<< "$exposed" || true)
if [ -z "$exposed" ] || grep -qx 'NO_CORE_DECLARATIONS' <<< "$exposed"; then
  problem "backend/scadbuddy/core/metrics.py" "no scadbuddy_* metric declarations found"
fi
exposed=$(grep -v -e '^MALFORMED_ROW ' -e '^NO_CORE_DECLARATIONS$' <<< "$exposed" || true)

# The Temporal SDK's own series, which each worker pushes over OTLP (#3788, #9385,
# workflows/sdk_metrics.py). The SDK declares them in its Rust core, out of this
# lint's reach, so the ones a dashboard may read are listed here with the labels
# they reach Prometheus with: the unit `s` gives the `_seconds` suffix (Prometheus's
# OTLP translation_strategy UnderscoreEscapingWithSuffixes), and the attributes are
# the ones temporalio 1.37 sends. Their `namespace` is the Temporal namespace.
sdk_histogram() { # name labels... -> its exposition lines
  local name=$1; shift
  printf '%s\n' "${name}_bucket $* le" "${name}_sum $*" "${name}_count $*"
}
exposed+=$'\n'$(
  sdk_histogram temporal_workflow_task_execution_latency_seconds namespace service_name task_queue workflow_type
  sdk_histogram temporal_workflow_task_schedule_to_start_latency_seconds namespace service_name task_queue
  sdk_histogram temporal_activity_schedule_to_start_latency_seconds namespace service_name task_queue activity_type
)
# scadbuddy-core's HTTP server series (#8208), which core pushes over OTLP
# (tools/go/telemetry): otelhttp's `http.server.request.duration`, with the attributes
# core sends, as Prometheus stores them (read on prod 2026-12-20: `count by (__name__)
# ({job="scadbuddy-core"})` and the labels of its series).
exposed+=$'\n'$(
  sdk_histogram http_server_request_duration_seconds http_request_method http_response_status_code http_route error_type url_scheme
)
# scadbuddy-core's AMS gauges (#9261, internal/printrecordings ObserveAMS), pushed the same
# way. Their units `%` and `Cel` give the suffixes `_percent` and `_celsius` (the unit map of
# https://github.com/prometheus/otlptranslator/blob/main/unit_namer.go).
exposed+=$'\n'"scadbuddy_ams_humidity_percent printer_id printer ams_id ams"
exposed+=$'\n'"scadbuddy_ams_temperature_celsius printer_id printer ams_id ams"
# scadbuddy-core's fleet upload gauges (#9617, internal/fleet ObserveUploads and Retention),
# and fleetd's own series (tools/go/fleetd/telemetry.go), pushed the same way: the unit `By`
# gives `_bytes` unless the name ends in it, `s` gives `_seconds`, and `{session}` nothing.
exposed+=$'\n'"scadbuddy_fleet_uploads_sessions machine state"
exposed+=$'\n'"scadbuddy_fleet_uploads_bytes"
# Core's series of the machines' recorded shells (tools/go/core/internal/fleet/shell.go, #11495).
exposed+=$'\n'"scadbuddy_fleet_shells_running machine state"
exposed+=$'\n'"scadbuddy_fleet_shells_opened_total kind record_input"
exposed+=$'\n'"scadbuddy_fleet_shells_ended_total outcome"
exposed+=$'\n'"scadbuddy_fleet_shells_recording_bytes_total"
exposed+=$'\n'"scadbuddy_fleet_shells_recording_missing_bytes_total"
exposed+=$'\n'"scadbuddy_fleet_shells_recording_refused_total reason"
# The snippets for them (tools/go/core/internal/fleet/snippets.go).
exposed+=$'\n'"scadbuddy_fleet_snippets_operations_total operation ran"
exposed+=$'\n'"scadbuddy_fleet_snippets_saved"
exposed+=$'\n'"fleetd_sessions"
exposed+=$'\n'"fleetd_sessions_ended"
exposed+=$'\n'"fleetd_registry_writes_total result"
exposed+=$'\n'"fleetd_uploads_files kind state"
exposed+=$'\n'"fleetd_uploads_sessions kind state"
exposed+=$'\n'"fleetd_uploads_writes_total kind result"
exposed+=$'\n'"fleetd_uploads_bytes_total kind"
exposed+=$'\n'"fleetd_uploads_last_success_seconds kind"
series_labels() { # series -> its declared labels on one line; fails when undeclared
  awk -v s="$1" '$1 == s { $1 = ""; print; found = 1 } END { exit !found }' <<< "$exposed"
}

# The span names the backend emits: one per render stage (render/jobs.py's
# `render.{name}`), and every literal its code passes to span()/detached_span().
span_literals() { # python files... -> the literals passed to span()/detached_span()
  cat "$@" | tr '\n' ' ' \
    | grep -oE '(^|[^A-Za-z_])(detached_)?span\(\s*"[^"]+"' | grep -oE '"[^"]+"' | tr -d '"' || true
}
bk="$root/backend/scadbuddy"
# The worker runs the render pipeline: render/ (but for submit.py, which the API
# calls), workflows/ and worker.py.
mapfile -t worker_files < <(
  { find "$bk/render" "$bk/workflows" -name '*.py' ! -path "$bk/render/submit.py"; echo "$bk/worker.py"; } | sort
)
mapfile -t api_files < <(
  find "$bk" -name '*.py' ! -path "$bk/render/*" ! -path "$bk/workflows/*" ! -path "$bk/worker.py"
  echo "$bk/render/submit.py"
)
worker_names=$(
  {
    # The whole Literal[...], which ruff format may wrap over several lines.
    awk '/^RenderStage = Literal\[/ { on = 1 } on { print } on && /\]/ { exit }' "$metrics_py" \
      | grep -oE '"[a-z_]+"' | tr -d '"' | sed 's/^/render./' || true
    span_literals "${worker_files[@]}"
  } | sort -u
)
[ -n "$worker_names" ] \
  || problem "backend/scadbuddy" "the workers have no RenderStage and pass no literal to span()/detached_span()"
api_names=$(span_literals "${api_files[@]}" | sort -u)
[ -n "$api_names" ] \
  || problem "backend/scadbuddy" "scadbuddy-api passes no literal to span()/detached_span()"
# openscad.export is run_openscad's span, and the API calls run_openscad too
# (library/scad.py, api/params.py, api/models.py): both services emit it.
both_names="openscad.export"
# The names a TS tree passes to a tracer, outside its tests and fixtures (the
# header says which calls and files count).
ts_names() { # source dir
  find "$1" \( -name test -o -name mocks -o -name e2e \) -prune -o \
    -type f \( -name '*.ts' -o -name '*.tsx' \) ! -name '*.test.*' -print0 \
    | xargs -0 cat | tr '\n' ' ' \
    | grep -oE "((startSpan|startActiveSpan|withSpan|traceAction)\(\s*|\b[A-Z][A-Z0-9_]*_SPAN\s*(:\s*[A-Za-z]+\s*)?=\s*)['\"\`][^'\"\`]+['\"\`]" \
    | grep -oE "['\"\`][^'\"\`]+['\"\`]\$" | tr -d "'\"\`" | sort -u
}
# Each TS service's names, found once on first use.
declare -A ts_cache=()
unchecked=""
emitted() { # service name -> 0 when that service emits a span of that name
  local service=$1 name=$2 src probe
  case "$service" in
    scadbuddy-api) grep -qxF "$name" <<< "$api_names"$'\n'"$both_names"; return ;;
    scadbuddy-render | scadbuddy-print | scadbuddy-projects)
      grep -qxF "$name" <<< "$worker_names"$'\n'"$both_names"; return ;;
    scadbuddy-agent) src="$root/agent/src" probe="$root/agent/src/telemetry/setup.ts" ;;
    scadbuddy-web) src="$root/frontend/src" probe="$root/frontend/src/lib/tracing.ts" ;;
  esac
  if [ ! -f "$probe" ]; then
    [[ " $unchecked " == *" $service "* ]] || unchecked+=" $service"
    return 0
  fi
  [[ -v "ts_cache[$service]" ]] || ts_cache[$service]=$(ts_names "$src" || true)
  grep -qxF "$name" <<< "${ts_cache[$service]}"
}

lint_dashboard() { # repo-relative path of one dashboard
  local rel=$1 dash="$root/$1" name uid id prom_type tempo_type tempo_default ds_vars
  local where ds want series expr legend allowed group label ref query bad service
  name=$(basename "$rel" .json)

  uid=$(jq -r '.uid // ""' "$dash")
  [ "$uid" = "$name" ] || problem "$rel" "uid must be \"$name\", not \"$uid\""

  while read -r id; do
    problem "$rel" "panel id $id is used more than once"
  done < <(jq -r "$panels"' [panels | .id] | group_by(.) | map(select(length > 1) | .[0]) | .[]' "$dash")

  # The datasource variables, and the two the dashboard must have.
  ds_var() { # name -> "<plugin type>\t<default uid>", or nothing
    jq -r --arg n "$1" '.templating.list[]? | select(.type == "datasource" and .name == $n)
      | "\(.query)\t\(.current.value // "")"' "$dash"
  }
  IFS=$'\t' read -r prom_type _ < <(ds_var DS_PROMETHEUS; echo) || true
  [ "$prom_type" = prometheus ] \
    || problem "$rel" "needs a datasource variable DS_PROMETHEUS of type prometheus"
  IFS=$'\t' read -r tempo_type tempo_default < <(ds_var DS_TEMPO; echo) || true
  if [ "$tempo_type" != tempo ]; then
    problem "$rel" "needs a datasource variable DS_TEMPO of type tempo"
  elif [ "$tempo_default" != tempo ]; then
    problem "$rel" "DS_TEMPO must default to uid \"tempo\" (clusters#1596), not \"$tempo_default\""
  fi
  ds_vars=$(jq -r '[.templating.list[]? | select(.type == "datasource") | .name] | join(" ")' "$dash")

  # Every panel (not a row), every target, every query variable.
  while IFS=$'\t' read -r where ds; do
    if [[ "$ds" =~ ^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$ ]] && [[ " $ds_vars " == *" ${BASH_REMATCH[1]} "* ]]; then
      continue
    fi
    problem "$rel" "$where: datasource must be a datasource variable (\${DS_PROMETHEUS} or \${DS_TEMPO}), not \"$ds\""
  done < <(jq -r "$panels"'
    [ (panels | select(.type != "row") | ["panel \(.id) (\(.title))", (.datasource.uid // "")]),
      (panels | select(.type != "row") | . as $p | .targets[]?
        | ["panel \($p.id) target \(.refId)", (.datasource.uid // "")]),
      (.templating.list[]? | select(.type == "query") | ["variable \(.name)", (.datasource.uid // "")]) ]
    | .[] | @tsv' "$dash")

  # Only trace searches read Tempo: until clusters#1596 Phase 4 adds the
  # datasource, a Tempo panel shows no data and nothing else is affected, so no
  # PromQL target and no variable may sit on ${DS_TEMPO}.
  while IFS=$'\t' read -r where want ds; do
    if [ "$want" = UNSUPPORTED ]; then
      problem "$rel" "$where: unsupported target kind (queryType \"$ds\"); a target is TraceQL (queryType traceql) or PromQL (expr)"
      continue
    fi
    [ "$ds" = "\${$want}" ] || problem "$rel" "$where: must use \${$want}, not \"$ds\""
  done < <(jq -r "$panels"'
    [ (panels | . as $p | .targets[]?
        | if .queryType == "traceql" then ["panel \($p.id) target \(.refId)", "DS_TEMPO", (.datasource.uid // "")]
          elif has("expr") then ["panel \($p.id) target \(.refId)", "DS_PROMETHEUS", (.datasource.uid // "")]
          else ["panel \($p.id) target \(.refId)", "UNSUPPORTED", (.queryType // "")] end),
      (.templating.list[]? | select(.type == "query") | ["variable \(.name)", "DS_PROMETHEUS", (.datasource.uid // "")]) ]
    | .[] | @tsv' "$dash")

  while read -r series; do
    [ -n "$series" ] || continue
    series_labels "$series" > /dev/null \
      || problem "$rel" "$series is not a metric backend/scadbuddy/core/metrics.py or backend/scadbuddy/camera/ declares, nor a Temporal SDK, scadbuddy-core or fleetd series this lint lists"
  done < <(jq -r "$panels"' [panels | .targets[]? | .expr // empty] + [.templating.list[]? | .query | objects | .query // empty] | .[]' "$dash" \
    | grep -oE '(scadbuddy|temporal|http_server|fleetd)_[a-z0-9_]+' | sort -u)

  # Prometheus stores a pushed histogram's bounds in their shortest form (`le="10"`, read on
  # prod 2026-12-21: `count by (le) (http_server_request_duration_seconds_bucket)`), so
  # `le="10.0"` and `le="0.50"` match nothing, nor does such an alternative of a `le=~"..."`.
  while IFS= read -r bound; do
    [ -n "$bound" ] || continue
    problem "$rel" "$bound matches no bucket: write the bound with no trailing zero in a fraction"
  done < <(jq -r "$panels"' panels | .targets[]? | .expr // empty' "$dash" \
    | grep -oE '\ble=~?"[^"]*"' | sort -u | awk -F'"' '{
        count = split($2, bounds, /[|()]/)
        for (i = 1; i <= count; i++) {
          gsub(/\\/, "", bounds[i])
          if (bounds[i] ~ /^[0-9]+\.[0-9]*0$/) print ($1 == "le=" ? $0 : bounds[i] " in " $0)
        }
      }')

  # The labels a target's by()/without() grouping and {{label}} legend name must
  # be ones a series in its query declares (`le` comes with a _bucket), or ones
  # Prometheus names after the push's resource (job, instance): a misspelt
  # label would collapse the panel into one unlabelled series without an error.
  while IFS=$'\t' read -r where expr legend; do
    allowed=" instance job "
    while read -r series; do
      [ -n "$series" ] || continue
      allowed+="$(series_labels "$series" || true) "
    done < <(grep -oE '(scadbuddy|temporal|http_server|fleetd)_[a-z0-9_]+' <<< "$expr" | sort -u)
    while read -r group; do
      [ -n "$group" ] || continue
      read -ra group_labels <<< "$(sed -E 's/^[a-z]+\s*\(//; s/\)$//; s/,/ /g' <<< "$group")"
      for label in "${group_labels[@]}"; do
        [[ "$allowed" == *" $label "* ]] \
          || problem "$rel" "$where: $group: \"$label\" is not a label of the series the query reads"
      done
    done < <(grep -oE '\b(by|without)\s*\([^)]*\)' <<< "$expr")
    while read -r ref; do
      [ -n "$ref" ] || continue
      label=$(tr -d '{} ' <<< "$ref")
      [[ "$allowed" == *" $label "* ]] \
        || problem "$rel" "$where: legend $ref: \"$label\" is not a label of the series the query reads"
    done < <(grep -oE '\{\{\s*[A-Za-z_][A-Za-z0-9_]*\s*\}\}' <<< "$legend")
  done < <(jq -r "$panels"' panels | . as $p | .targets[]? | select(has("expr"))
    | ["panel \($p.id) target \(.refId)", .expr, (.legendFormat // "")] | @tsv' "$dash")

  while IFS=$'\t' read -r where query; do
    mapfile -t services < <(grep -oE 'resource\.service\.name\s*=\s*"[^"]*"' <<< "$query" | sed -E 's/.*"(.*)"/\1/' | sort -u)
    if [ "${#services[@]}" -eq 0 ]; then
      problem "$rel" "$where: a TraceQL query must filter on resource.service.name"
      continue
    fi
    if [ "${#services[@]}" -gt 1 ]; then
      problem "$rel" "$where: a TraceQL query must name one resource.service.name, not ${services[*]}"
      continue
    fi
    bad=false
    for service in "${services[@]}"; do
      case "$service" in
        scadbuddy-api | scadbuddy-render | scadbuddy-print | scadbuddy-projects | scadbuddy-agent | scadbuddy-web) ;;
        *) problem "$rel" "$where: \"$service\" is not a ScadBuddy service.name"; bad=true ;;
      esac
    done
    $bad && continue
    if grep -qE '(^|[^.A-Za-z_])name\s*(=~|!~|!=)' <<< "$query"; then
      problem "$rel" "$where: match span names exactly (name=\"…\"), so this lint can check them"
    fi
    while read -r name; do
      [ -n "$name" ] || continue
      emitted "${services[0]}" "$name" \
        || problem "$rel" "$where: ${services[0]} emits no span named \"$name\""
    done < <(grep -oE '(^|[^.A-Za-z_])name\s*=\s*"[^"]*"' <<< "$query" | sed -E 's/.*"(.*)"/\1/')
  done < <(jq -r "$panels"' panels | . as $p | .targets[]? | select(.queryType == "traceql")
    | ["panel \($p.id) target \(.refId)", .query] | @tsv' "$dash")
}

for rel in "${dashboards[@]}"; do
  lint_dashboard "$rel"
done
for service in $unchecked; do
  echo "::notice::$service has no tracing module in this tree yet; its span names in deploy/grafana are unchecked"
done

# What the sidecar will load: one ConfigMap per dashboard, and nothing else.
kz_rel=deploy/grafana/kustomization.yaml
if ! command -v "$kustomize" > /dev/null 2>&1; then
  problem "$kz_rel" "kustomize not found (set KUSTOMIZE)"
elif ! built=$("$kustomize" build "$root/deploy/grafana" 2>&1); then
  problem "$kz_rel" "kustomize build failed: $(head -n 1 <<< "$built")"
else
  count=$(yq ea -N '[.] | length' - <<< "$built")
  [ "$count" = "${#dashboards[@]}" ] \
    || problem "$kz_rel" "must build one ConfigMap per dashboard (${#dashboards[@]}), not $count document(s)"
  for rel in "${dashboards[@]}"; do
    name=$(basename "$rel" .json)
    meta=$(cm="$name-dashboard" yq ea -N 'select(.metadata.name == strenv(cm))
      | [.kind, .metadata.name, (.metadata.namespace // "-"), (.metadata.labels.grafana_dashboard // "-"), (.data | keys | join(","))] | join(" ")' - <<< "$built")
    if [ "$meta" != "ConfigMap $name-dashboard cattle-dashboards 1 $name.json" ]; then
      problem "$kz_rel" "$rel must build into one ConfigMap $name-dashboard in cattle-dashboards labelled grafana_dashboard: \"1\" holding only $name.json (got: ${meta:-none})"
    elif ! diff -q <(cm="$name-dashboard" f="$name.json" yq ea -r 'select(.metadata.name == strenv(cm)) | .data[strenv(f)]' - <<< "$built" | jq -S .) \
      <(jq -S . "$root/$rel") > /dev/null; then
      problem "$kz_rel" "the ConfigMap's $name.json is not $rel"
    fi
  done
fi

[ "$problems" -eq 0 ] || exit 1
echo "lint-dashboard: ok (${#dashboards[@]} dashboards)"
