#!/usr/bin/env bash
# Tests for lint-dashboard.sh, the CI check on deploy/grafana/ (#988, spec
# 2026-10-01 §7). Each case copies this repo's real dashboard and backend
# sources into a temp tree, breaks one thing, and asserts the lint both fails
# and names the problem. The untouched copy must pass, or every failure below
# could be the lint failing on everything; that case is also the check that
# the real dashboard queries only series and spans the real backend has.
#
# Runs in ci.yml's `lint` job after the pinned kustomize is installed
# ($KUSTOMIZE, as for the lint itself). Needs jq, mikefarah yq v4 and python3.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
script="$here/lint-dashboard.sh"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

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

# One pristine copy, made once; good() resets the case tree from it.
mkdir -p "$tmp/pristine/deploy" "$tmp/pristine/backend"
cp -R "$repo/deploy/grafana" "$tmp/pristine/deploy/"
cp -R "$repo/backend/scadbuddy" "$tmp/pristine/backend/"
# The agent's and browser's sources too, so this case checks what CI checks
# once their tracing modules land.
for d in agent frontend; do
  if [ -d "$repo/$d/src" ]; then
    mkdir -p "$tmp/pristine/$d"
    cp -R "$repo/$d/src" "$tmp/pristine/$d/"
  fi
done
r="$tmp/repo"
good() {
  rm -rf "$r"
  cp -R "$tmp/pristine" "$r"
}

dash="$r/deploy/grafana/scadbuddy.json"
# edit <jq filter>: rewrite the case tree's dashboard.
edit() {
  jq "$1" "$dash" > "$dash.new" && mv "$dash.new" "$dash"
}
# The id of the first panel whose target runs a TraceQL query naming $1.
tempo_panel() {
  jq -r --arg s "$1" '[.panels[] | select(any(.targets[]?; .query? // "" | contains($s))) | .id][0]' "$dash"
}

# run: "<exit>:<problem lines, '|'-joined>", so a case asserts on both.
run() {
  local out status
  set +e
  out="$("$script" "$r" 2>&1)"
  status=$?
  set -e
  printf '%s:%s' "$status" "$(printf '%s\n' "$out" | grep -E '^deploy/grafana/' | paste -sd'|' -)"
}

f=deploy/grafana/scadbuddy.json
a=deploy/grafana/scadbuddy-api.json
k=deploy/grafana/kustomization.yaml
# overview_only: drop every dashboard but the overview (and its ConfigMaps), for the
# cases below that assert on the overview's agent panels alone.
overview_only() {
  find "$r/deploy/grafana" -name '*.json' ! -name scadbuddy.json -delete
  yq -i '.configMapGenerator |= map(select(.name == "scadbuddy-dashboard"))' "$r/$k"
}

good
check 'the real dashboard passes against the real backend' '0:' "$(run)"

good
printf '{"uid": "scadbuddy",' > "$dash"
check 'invalid JSON fails' "1:$f: missing or not valid JSON" "$(run)"

good
edit '.uid = "scadbuddy-v2"'
check 'another uid fails' "1:$f: uid must be \"scadbuddy\", not \"scadbuddy-v2\"" "$(run)"

good
edit '.panels[2].id = .panels[1].id'
id=$(jq -r '.panels[1].id' "$dash")
check 'a duplicated panel id fails' "1:$f: panel id $id is used more than once" "$(run)"

good
edit '(.panels[] | select(.id == 2) | .datasource.uid) = "prometheus"'
check 'a hard-coded panel datasource fails' \
  "1:$f: panel 2 (Queue): datasource must be a datasource variable (\${DS_PROMETHEUS} or \${DS_TEMPO}), not \"prometheus\"" \
  "$(run)"

good
# shellcheck disable=SC2016 # a literal ${DS_LOKI}, for jq
edit '(.panels[] | select(.id == 2) | .datasource.uid) = "${DS_LOKI}"'
check 'an undeclared datasource variable fails' \
  "1:$f: panel 2 (Queue): datasource must be a datasource variable (\${DS_PROMETHEUS} or \${DS_TEMPO}), not \"\${DS_LOKI}\"" \
  "$(run)"

good
# shellcheck disable=SC2016 # a literal ${DS_TEMPO}, for jq
edit '(.panels[] | select(.id == 2) | .targets[0].datasource.uid) = "${DS_TEMPO}"'
check 'a PromQL target on the Tempo datasource fails' \
  "1:$f: panel 2 target A: must use \${DS_PROMETHEUS}, not \"\${DS_TEMPO}\"" \
  "$(run)"

good
# shellcheck disable=SC2016 # a literal ${DS_TEMPO}, for jq
jq '(.templating.list[] | select(.name == "route") | .datasource.uid) = "${DS_TEMPO}"' "$r/$a" > "$r/$a.new"
mv "$r/$a.new" "$r/$a"
check 'a query variable on the Tempo datasource fails' \
  "1:$a: variable route: must use \${DS_PROMETHEUS}, not \"\${DS_TEMPO}\"" \
  "$(run)"

good
edit '(.templating.list[] | select(.name == "DS_TEMPO") | .current.value) = "P214B5B846CF3925F"'
check 'a Tempo default other than uid tempo fails' \
  "1:$f: DS_TEMPO must default to uid \"tempo\" (clusters#1596), not \"P214B5B846CF3925F\"" \
  "$(run)"

good
edit '(.panels[] | select(.id == 2) | .targets[0].expr) = "max(scadbuddy_render_queue_lenght)"'
check 'a series the backend does not declare fails' \
  "1:$f: scadbuddy_render_queue_lenght is not a metric backend/scadbuddy/core/metrics.py or backend/scadbuddy/camera/ declares, nor a Temporal SDK, scadbuddy-core or fleetd series this lint lists" \
  "$(run)"

good
edit '(.panels[] | select(.id == 2) | .targets[0].expr) = "max(scadbuddy_render_queue_depth_total)"'
check 'a _total suffix on a gauge fails' \
  "1:$f: scadbuddy_render_queue_depth_total is not a metric backend/scadbuddy/core/metrics.py or backend/scadbuddy/camera/ declares, nor a Temporal SDK, scadbuddy-core or fleetd series this lint lists" \
  "$(run)"

good
edit '(.panels[] | select(.id == 2) | .targets[0].expr) = "sum(rate(scadbuddy_render_jobs_finished_bucket[5m]))"'
check 'a _bucket suffix on a counter fails' \
  "1:$f: scadbuddy_render_jobs_finished_bucket is not a metric backend/scadbuddy/core/metrics.py or backend/scadbuddy/camera/ declares, nor a Temporal SDK, scadbuddy-core or fleetd series this lint lists" \
  "$(run)"

good
edit '(.panels[] | select(.id == 2) | .targets[0].expr) = "sum(rate(scadbuddy_render_jobs_finished[5m]))"'
check 'a counter read without _total fails' \
  "1:$f: scadbuddy_render_jobs_finished is not a metric backend/scadbuddy/core/metrics.py or backend/scadbuddy/camera/ declares, nor a Temporal SDK, scadbuddy-core or fleetd series this lint lists" \
  "$(run)"

good
sed -i 's/"scadbuddy_camera_backlog_bytes"/"scadbuddy_camera_backlog_bytez"/' "$r/backend/scadbuddy/camera/recorder.py"
check 'a camera series renamed in its module fails the dashboard that reads it (#7328)' \
  "1:deploy/grafana/scadbuddy-printing.json: scadbuddy_camera_backlog_bytes is not a metric backend/scadbuddy/core/metrics.py or backend/scadbuddy/camera/ declares, nor a Temporal SDK, scadbuddy-core or fleetd series this lint lists" \
  "$(run | cut -d'|' -f1)"

good
sed -i 's/"scadbuddy_camera_viewers"/"scadbuddy_camera_viewerz"/' "$r/backend/scadbuddy/camera/edge.py"
check 'an ObservedGauge series is read, so a rename fails the dashboard (#7330)' \
  "1:deploy/grafana/scadbuddy-printing.json: scadbuddy_camera_viewers is not a metric backend/scadbuddy/core/metrics.py or backend/scadbuddy/camera/ declares, nor a Temporal SDK, scadbuddy-core or fleetd series this lint lists" \
  "$(run | cut -d'|' -f1)"

good
sed -i 's/^    \["printer"\],$/    ["pod"],/' "$r/backend/scadbuddy/camera/edge.py"
check 'an ObservedGauge label list is read: a label it does not declare fails (#7330)' \
  "1" "$(run | grep -c 'by (printer): "printer" is not a label of the series the query reads')"

good
sed -i 's/"scadbuddy_filament_stock_grams",/"scadbuddy_filament_stock_gramz",/' "$r/backend/scadbuddy/core/metrics.py"
check 'a series renamed in the FILAMENT_SERIES table fails the dashboard that reads it (#6785)' \
  "1:deploy/grafana/scadbuddy-filament.json: scadbuddy_filament_stock_grams is not a metric backend/scadbuddy/core/metrics.py or backend/scadbuddy/camera/ declares, nor a Temporal SDK, scadbuddy-core or fleetd series this lint lists" \
  "$(run | cut -d'|' -f1)"

good
sed -i 's/"scadbuddy_filament_stock_grams",/"scadbuddy_filament_stock_grams", "no labels",/' "$r/backend/scadbuddy/core/metrics.py"
out="$(run | cut -d'|' -f1)"
check 'a FILAMENT_SERIES row that is not a 3-tuple fails and is named (#6785)' \
  "1:" "${out%%:*}:"
msg="$("$script" "$r" 2>&1 || true)"
check 'the malformed row message names the table' \
  "yes" "$(grep -q 'metrics.py: FILAMENT_SERIES row at line [0-9]* is not' <<< "$msg" && echo yes || echo no)"

good
sed -i '0,/("material", "brand", "location_kind"),/s//"material",/' "$r/backend/scadbuddy/core/metrics.py"
msg="$("$script" "$r" 2>&1 || true)"
check 'a FILAMENT_SERIES row whose labels are not a tuple fails and is named (#6814)' \
  "yes" "$(grep -q 'metrics.py: FILAMENT_SERIES row at line [0-9]* is not' <<< "$msg" && echo yes || echo no)"

good
sed -i '0,/("material", "brand", "location_kind"),/s//("material", brand_label, "location_kind"),/' "$r/backend/scadbuddy/core/metrics.py"
msg="$("$script" "$r" 2>&1 || true)"
check 'a FILAMENT_SERIES row with a label that is not a string constant fails and is named (#6814)' \
  "yes" "$(grep -q 'metrics.py: FILAMENT_SERIES row at line [0-9]* is not' <<< "$msg" && echo yes || echo no)"

good
sed -i 's/^FILAMENT_SERIES: .* = ($/&\n    ("scadbuddy_filament_label_less", "A gauge with no labels.", ()),/' "$r/backend/scadbuddy/core/metrics.py"
jq '(.panels[] | select(.id == 2) | .targets[0]) |= (.expr = "sum(scadbuddy_filament_label_less)" | .legendFormat = "total")' \
  "$r/deploy/grafana/scadbuddy-filament.json" > "$r/filament.new"
mv "$r/filament.new" "$r/deploy/grafana/scadbuddy-filament.json"
check 'a FILAMENT_SERIES row with () labels is declared, and a query with no by() on it passes (#6814)' \
  '0:' "$(run)"

good
edit '(.panels[] | select(.id == 6) | .targets[0].expr) |= sub("by \\(le, stage\\)"; "by (le, stages)")'
check 'a by() label the metric does not declare fails' \
  "1:$f: panel 6 target A: by (le, stages): \"stages\" is not a label of the series the query reads" \
  "$(run)"

good
edit '(.panels[] | select(.id == 6) | .targets[0].legendFormat) = "{{phase}}"'
check 'a legend label the metric does not declare fails' \
  "1:$f: panel 6 target A: legend {{phase}}: \"phase\" is not a label of the series the query reads" \
  "$(run)"

good
edit '(.panels[] | select(.id == 6) | .targets[0].expr) |= sub("by \\(le, stage\\)"; "without (stage, instance)")'
check 'without() labels the metric declares, and a label of the push, pass' '0:' "$(run)"

good
edit '(.panels[] | select(.id == 6) | .targets[0].expr) = "sum(rate(scadbuddy_render_stage_seconds_bucket{le=\"10.0\"}[5m]))"'
check 'a whole bucket bound written with a fraction fails' \
  "1:$f: le=\"10.0\" matches no bucket: write the bound with no trailing zero in a fraction" \
  "$(run | grep 'matches no bucket' || true)"

good
edit '(.panels[] | select(.id == 6) | .targets[0].expr) = "sum(rate(scadbuddy_render_stage_seconds_bucket{le=\"0.50\"}[5m]))"'
check 'a bucket bound written with a trailing zero fails' \
  "1:$f: le=\"0.50\" matches no bucket: write the bound with no trailing zero in a fraction" \
  "$(run | grep 'matches no bucket' || true)"

good
edit '(.panels[] | select(.id == 6) | .targets[0].expr) = "sum(rate(scadbuddy_render_stage_seconds_bucket{le=~\"0.50|1\"}[5m]))"'
check 'a bucket bound with a trailing zero in a regex matcher fails' \
  "1:$f: 0.50 in le=~\"0.50|1\" matches no bucket: write the bound with no trailing zero in a fraction" \
  "$(run | grep 'matches no bucket' || true)"

good
edit '(.panels[] | select(.id == 6) | .targets[0].expr) = "sum(rate(scadbuddy_render_stage_seconds_bucket{le=~\"(1|2\\\\.0)\"}[5m]))"'
check 'an escaped one in a group fails too' \
  "1:$f: 2.0 in le=~\"(1|2\\\\.0)\" matches no bucket: write the bound with no trailing zero in a fraction" \
  "$(run | grep 'matches no bucket' || true)"

good
edit '(.panels[] | select(.id == 6) | .targets[0].expr) = "sum(rate(scadbuddy_render_stage_seconds_bucket{le=~\"0.05|10\",le=\"0.5\"}[5m]))"'
check 'bucket bounds in their shortest form pass' '' "$(run | grep 'matches no bucket' || true)"

good
edit '(.panels[] | select(.id == 2) | .targets[0].expr) = "sum by (le) (scadbuddy_render_queue_depth)"'
check 'le on a series that is not a _bucket fails' \
  "1:$f: panel 2 target A: by (le): \"le\" is not a label of the series the query reads" \
  "$(run)"

# The metric declarations are parsed as Python, not split on a literal
# `registry=r` (#1190): a declaration that passes its registry another way, or
# its labels as a tuple or `labelnames=` (#1233), is still its own metric with
# its own labels.
good
m="$r/backend/scadbuddy/core/metrics.py"
sed -i 's/registry=r,/registry=self.registry,/' "$m"
check 'declarations without a literal registry=r pass' '0:' "$(run)"

good
python3 - "$m" <<'PY'
import sys
p = sys.argv[1]
s = open(p).read()
s = s.replace('["operation"],\n            registry=r,', 'labelnames=("operation",),\n            registry=r,', 1)
s = s.replace('"scadbuddy_render_queue_depth",', '"scadbuddy_render_queue_depth",\n            "Jobs waiting.",\n            ("stage", "phase"),\n            registry=r,\n        )\n        self.unused = Gauge(\n            "scadbuddy_unused_gauge",', 1)
open(p, "w").write(s)
PY
edit '(.panels[] | select(.id == 2) | .targets[0].expr) = "sum by (phase) (scadbuddy_render_queue_depth) + sum by (operation) (scadbuddy_render_store_errors_total)"'
check 'tuple and labelnames= labels are read' '0:' "$(run)"

# No declaration found, or no span literal, is a problem the lint names, not a
# grep failing under pipefail that ends it silently (#1211).
good
printf 'from scadbuddy.core.instruments import Gauge\nRenderStage = Literal["render"]\n' > "$m"
out="$("$script" "$r" 2>&1)" && status=0 || status=$?
check 'a metrics.py with no declarations is named as a problem' \
  '1:yes' "$status:$(grep -qxF 'backend/scadbuddy/core/metrics.py: no scadbuddy_* metric declarations found' <<< "$out" && echo yes || echo no)"

good
find "$r/backend/scadbuddy" -name '*.py' -exec sed -i -E 's/(^|[^A-Za-z_])(detached_)?span\(/\1nospan(/g' {} +
out="$("$script" "$r" 2>&1)" && status=0 || status=$?
check 'a backend with no span literals is named as a problem' \
  '1:yes' "$status:$(grep -qxF 'backend/scadbuddy: scadbuddy-api passes no literal to span()/detached_span()' <<< "$out" && echo yes || echo no)"

good
p=$(tempo_panel 'render.render')
edit "(.panels[] | select(.id == $p) | .targets[0].query) = \"{resource.service.name=\\\"scadbuddy-render\\\" && name=\\\"render.openscad\\\"}\""
check 'a span name the backend never emits fails' \
  "1:$f: panel $p target A: scadbuddy-render emits no span named \"render.openscad\"" \
  "$(run)"

good
p=$(tempo_panel 'render.render')
edit "(.panels[] | select(.id == $p) | .targets[0].query) = \"{name=\\\"render.render\\\"}\""
check 'a TraceQL query without a service filter fails' \
  "1:$f: panel $p target A: a TraceQL query must filter on resource.service.name" \
  "$(run)"

good
p=$(tempo_panel 'render.render')
edit "(.panels[] | select(.id == $p) | .targets[0].query) = \"{resource.service.name=\\\"scadbuddy-worker\\\"}\""
check "an unknown service.name fails, the workers' old shared one included (#2292)" \
  "1:$f: panel $p target A: \"scadbuddy-worker\" is not a ScadBuddy service.name" \
  "$(run)"

good
p=$(tempo_panel 'render.render')
edit "(.panels[] | select(.id == $p) | .targets[0].query) = \"{resource.service.name=\\\"scadbuddy-api\\\" && name=\\\"render.render\\\"}\""
check 'a worker-only span named under scadbuddy-api fails' \
  "1:$f: panel $p target A: scadbuddy-api emits no span named \"render.render\"" \
  "$(run)"

good
p=$(tempo_panel 'render.render')
edit "(.panels[] | select(.id == $p) | .targets[0].query) = \"{resource.service.name=\\\"scadbuddy-render\\\" && name=\\\"render.submit\\\"}\""
check 'an API-only span named under scadbuddy-render fails' \
  "1:$f: panel $p target A: scadbuddy-render emits no span named \"render.submit\"" \
  "$(run)"

good
p=$(tempo_panel 'render.render')
edit "(.panels[] | select(.id == $p) | .targets[0].query) = \"{resource.service.name=\\\"scadbuddy-api\\\" && name=\\\"openscad.export\\\"}\""
check 'a span both backend services emit passes under either' '0:' "$(run)"

good
p=$(tempo_panel 'render.render')
edit "(.panels[] | select(.id == $p) | .targets[0].queryType) = \"traceqlSearch\""
check 'a Tempo search target that is not TraceQL fails' \
  "1:$f: panel $p target A: unsupported target kind (queryType \"traceqlSearch\"); a target is TraceQL (queryType traceql) or PromQL (expr)" \
  "$(run)"

good
p=$(tempo_panel 'render.render')
# shellcheck disable=SC2016 # a literal ${DS_PROMETHEUS}, for jq
edit "(.panels[] | select(.id == $p) | .targets[0].datasource.uid) = \"\${DS_PROMETHEUS}\""
check 'a TraceQL target on the Prometheus datasource fails' \
  "1:$f: panel $p target A: must use \${DS_TEMPO}, not \"\${DS_PROMETHEUS}\"" \
  "$(run)"

good
p=$(tempo_panel 'render.render')
edit "(.panels[] | select(.id == $p) | .targets[0].query) = \"{resource.service.name=\\\"scadbuddy-render\\\" && name=~\\\"render.*\\\"}\""
check 'a span-name regex fails' \
  "1:$f: panel $p target A: match span names exactly (name=\"…\"), so this lint can check them" \
  "$(run)"

good
p=$(tempo_panel 'render.render')
edit "(.panels[] | select(.id == $p) | .targets[0].query) = \"{resource.service.name=\\\"scadbuddy-render\\\" && name!=\\\"render.renderr\\\"}\""
check 'a span-name != fails' \
  "1:$f: panel $p target A: match span names exactly (name=\"…\"), so this lint can check them" \
  "$(run)"

good
p=$(tempo_panel 'render.render')
edit "(.panels[] | select(.id == $p) | .targets[0].query) = \"{resource.service.name=\\\"scadbuddy-api\\\" && name=\\\"render.render\\\"} >> {resource.service.name=\\\"scadbuddy-agent\\\" && name=\\\"agent.turn\\\"}\""
check 'a TraceQL query naming two services fails' \
  "1:$f: panel $p target A: a TraceQL query must name one resource.service.name, not scadbuddy-agent scadbuddy-api" \
  "$(run)"

# The agent's span names are checked once its tracing module exists (row 3).
good
overview_only
rm -rf "$r/agent"
mkdir -p "$r/agent/src"
mkdir -p "$r/agent/src/telemetry" && : > "$r/agent/src/telemetry/setup.ts"
turn=$(tempo_panel 'agent.turn')
approval=$(tempo_panel 'agent.approval')
check 'agent span names absent from agent/src fail once it traces' \
  "1:$f: panel $turn target A: scadbuddy-agent emits no span named \"agent.turn\"|$f: panel $turn target B: scadbuddy-agent emits no span named \"agent.turn\"|$f: panel $approval target A: scadbuddy-agent emits no span named \"agent.approval\"" \
  "$(run)"

good
overview_only
rm -rf "$r/agent"
mkdir -p "$r/agent/src"
mkdir -p "$r/agent/src/telemetry" && : > "$r/agent/src/telemetry/setup.ts"
printf 'const t = tracer()\nt.startSpan("agent.turn")\nwithSpan("agent.approval", {}, run)\n' > "$r/agent/src/spans.ts"
check 'agent span names passed to a tracer call pass' '0:' "$(run)"

good
overview_only
rm -rf "$r/agent"
mkdir -p "$r/agent/src"
mkdir -p "$r/agent/src/telemetry" && : > "$r/agent/src/telemetry/setup.ts"
printf 'export const TURN_SPAN = "agent.turn"\nexport const APPROVAL_SPAN = "agent.approval"\n' > "$r/agent/src/spans.ts"
check 'agent span-name constants pass' '0:' "$(run)"

# Only a constant named *_SPAN is a span name; other SPAN-ish constants are not.
good
overview_only
rm -rf "$r/agent"
mkdir -p "$r/agent/src"
mkdir -p "$r/agent/src/telemetry" && : > "$r/agent/src/telemetry/setup.ts"
printf 'export const SPAN_ATTR_TURN = "agent.turn"\nexport const SPAN_NAME_APPROVAL = "agent.approval"\n' > "$r/agent/src/spans.ts"
check 'SPAN_ATTR_* and SPAN_NAME_* constants are not span names' \
  "1:$f: panel $turn target A: scadbuddy-agent emits no span named \"agent.turn\"|$f: panel $turn target B: scadbuddy-agent emits no span named \"agent.turn\"|$f: panel $approval target A: scadbuddy-agent emits no span named \"agent.approval\"" \
  "$(run)"

# A name that is only quoted somewhere else is not a span the agent emits.
good
overview_only
rm -rf "$r/agent"
mkdir -p "$r/agent/src/mocks" "$r/agent/test"
mkdir -p "$r/agent/src/telemetry" && : > "$r/agent/src/telemetry/setup.ts"
printf 'const x = ["agent.turn", "agent.approval"]\nlog("agent.turn")\n' > "$r/agent/src/log.ts"
printf 'startSpan("agent.turn")\n' > "$r/agent/src/spans.test.ts"
printf 'startSpan("agent.turn")\n' > "$r/agent/src/mocks/m.ts"
printf 'startSpan("agent.approval")\n' > "$r/agent/test/t.ts"
check 'agent span names only in tests, mocks or non-tracer literals fail' \
  "1:$f: panel $turn target A: scadbuddy-agent emits no span named \"agent.turn\"|$f: panel $turn target B: scadbuddy-agent emits no span named \"agent.turn\"|$f: panel $approval target A: scadbuddy-agent emits no span named \"agent.approval\"" \
  "$(run)"

good
rm -rf "$r/agent"
out="$("$script" "$r" 2>&1)" || true
check 'agent span names are unchecked, with a notice, before the agent traces' \
  'yes' "$(grep -q '^::notice::scadbuddy-agent has no tracing module' <<< "$out" && echo yes || echo no)"

good
yq -i '.configMapGenerator[0].options.labels = {}' "$r/$k"
check 'a ConfigMap without the sidecar label fails' \
  "1:$k: $f must build into one ConfigMap scadbuddy-dashboard in cattle-dashboards labelled grafana_dashboard: \"1\" holding only scadbuddy.json (got: ConfigMap scadbuddy-dashboard cattle-dashboards - scadbuddy.json)" \
  "$(run)"

good
yq -i 'del(.configMapGenerator[0].namespace)' "$r/$k"
check 'a ConfigMap outside cattle-dashboards fails' \
  "1:$k: $f must build into one ConfigMap scadbuddy-dashboard in cattle-dashboards labelled grafana_dashboard: \"1\" holding only scadbuddy.json (got: ConfigMap scadbuddy-dashboard - 1 scadbuddy.json)" \
  "$(run)"

# Every dashboard in deploy/grafana is linted, not only the overview (#2289).
good
jq '.uid = "scadbuddy-http"' "$r/$a" > "$r/$a.new" && mv "$r/$a.new" "$r/$a"
check 'a dashboard whose uid is not its file name fails' \
  "1:$a: uid must be \"scadbuddy-api\", not \"scadbuddy-http\"" \
  "$(run)"

good
jq '(.panels[] | select(.type == "stat") | .targets[0].expr) |= sub("scadbuddy_http_requests_total"; "scadbuddy_http_requests")' "$r/$a" > "$r/$a.new" && mv "$r/$a.new" "$r/$a"
check 'an undeclared series in another dashboard is named under its file' \
  "1:$a: scadbuddy_http_requests is not a metric backend/scadbuddy/core/metrics.py or backend/scadbuddy/camera/ declares, nor a Temporal SDK, scadbuddy-core or fleetd series this lint lists" \
  "$(run)"

good
jq '(.panels[] | select(.type == "stat") | .targets[0].expr) |= sub("scadbuddy_http_requests_total"; "temporal_workflow_task_latency_count")' "$r/$a" > "$r/$a.new" && mv "$r/$a.new" "$r/$a"
check 'a Temporal SDK series this lint does not list fails' \
  "1:$a: temporal_workflow_task_latency_count is not a metric backend/scadbuddy/core/metrics.py or backend/scadbuddy/camera/ declares, nor a Temporal SDK, scadbuddy-core or fleetd series this lint lists" \
  "$(run)"

good
jq '(.panels[] | select(.type == "stat") | .targets[0].expr) |= sub("scadbuddy_http_requests_total"; "fleetd_uploads_file")' "$r/$a" > "$r/$a.new" && mv "$r/$a.new" "$r/$a"
check 'a fleetd series this lint does not list fails' \
  "1:$a: fleetd_uploads_file is not a metric backend/scadbuddy/core/metrics.py or backend/scadbuddy/camera/ declares, nor a Temporal SDK, scadbuddy-core or fleetd series this lint lists" \
  "$(run)"

good
jq '(.panels[] | select(.type == "stat") | .targets[0].expr) |= sub("scadbuddy_http_requests_total"; "http_server_request_size_bytes_count")' "$r/$a" > "$r/$a.new" && mv "$r/$a.new" "$r/$a"
check 'a scadbuddy-core HTTP series this lint does not list fails' \
  "1:$a: http_server_request_size_bytes_count is not a metric backend/scadbuddy/core/metrics.py or backend/scadbuddy/camera/ declares, nor a Temporal SDK, scadbuddy-core or fleetd series this lint lists" \
  "$(run)"

good
jq '(.panels[] | select(.title == "Go core: requests by route") | .targets[0].legendFormat) |= "{{http_path}}"' "$r/$a" > "$r/$a.new" && mv "$r/$a.new" "$r/$a"
check 'a label core'"'"'s HTTP series does not have fails' \
  "1:$a: panel 40 target A: legend {{http_path}}: \"http_path\" is not a label of the series the query reads" \
  "$(run)"

good
jq '.uid = "scadbuddy-extra"' "$r/$a" > "$r/deploy/grafana/scadbuddy-extra.json"
check 'a dashboard with no ConfigMap fails' \
  "1:$k: must build one ConfigMap per dashboard (9), not 8 document(s)|$k: deploy/grafana/scadbuddy-extra.json must build into one ConfigMap scadbuddy-extra-dashboard in cattle-dashboards labelled grafana_dashboard: \"1\" holding only scadbuddy-extra.json (got: none)" \
  "$(run)"

good
yq -i '.configMapGenerator[0].files += ["scadbuddy-api.json"]' "$r/$k"
check 'a ConfigMap holding two dashboards fails' \
  "1:$k: $f must build into one ConfigMap scadbuddy-dashboard in cattle-dashboards labelled grafana_dashboard: \"1\" holding only scadbuddy.json (got: ConfigMap scadbuddy-dashboard cattle-dashboards 1 scadbuddy-api.json,scadbuddy.json)" \
  "$(run)"

# Only the names the deploy vendors into clusters (eh-homelab/clusters#3734).
good
printf 'notes\n' > "$r/deploy/grafana/README.md"
check 'a file the deploy cannot vendor fails' \
  "1:deploy/grafana/README.md: is not kustomization.yaml or a [a-z0-9-]+.json dashboard, so the deploy cannot vendor it" \
  "$(run)"

good
mkdir "$r/deploy/grafana/panels"
check 'a subdirectory fails' \
  "1:deploy/grafana/panels: is not a regular file; the deploy vendors only kustomization.yaml and [a-z0-9-]+.json files" \
  "$(run)"

good
yq -i '.resources = ["missing.yaml"]' "$r/$k"
check 'a kustomization that does not build fails' '1' "$(run | cut -d: -f1)"

printf '\n%d passed, %d failed\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
