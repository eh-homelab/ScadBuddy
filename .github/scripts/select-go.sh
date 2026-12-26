#!/usr/bin/env bash
# Prints true when any changed path on stdin is Go's (spec 2026-10-13 §7), or
# is the `go` job's own wiring (ci.yml, this script, changed-paths.sh), as select-models.sh does.
# It also matches `docs/inventory-model/` and the migrations: Go tests read them.
# claudecreds' test reads the agent's rate-limit-reset-vectors.json (#7986); core's read the
# backend's event-stream-vectors.json (#7768), auth-vectors.json (#8038),
# plugin-seal-vectors.json (#8048), workspace-seal-vectors.json (#8131),
# blob-upload-vectors.json (#7958), pack-dir-vectors.json (#8137)
# and the python-json, activity-title, fetch-grant and assistant-cost vectors (#8046), and
# filament-preset-vectors.json and test-fixtures/filament/preset-wire.json (#7204). Core's seal,
# secrets and gate tests read secret-, payload-, subject-, approval-hash-, response-hash- and
# pending-input-vectors.json (#7709, #7712), tagreads reads test-fixtures/filament/tag-uid-vectors.json (#8226),
# devices reads device-assertion-vectors.json (#8574) and the app's notices.json (#11911), and costing reads cost-refusal-vectors.json
# (#9734), jsonv reads unstorable-vectors.json (#9922) and the preset-fork rules read
# preset-fork-vectors.json (#9990), and the preset detail's uses read preset-use-vectors.json
# (#10158), and the print recordings' presign seal reads camera-presign-seal-vectors.json
# (#7329), the footage sweep's seal camera-footage-seal-vectors.json (#7333) and the still's
# signed URL still-url-vectors.json (#10852), and entityhistory reads
# entity-history-vectors.json (#8206). Core's inventory store reads
# backend/scadbuddy/filament/shopping.py `_ITEM_LOCK` (#9146). Core's invoice-file read and
# invoice proposal read test-fixtures/inventory/invoice-text-wire.json (#8774). Core's
# filamentids test reads backend/scadbuddy/bambuddy/filament_ids.json (#10307). pluginpkg's tests
# read test-fixtures/plugin-package/ and the agent's hosted-plugin-hash-vectors.json. Core's
# settings catalogue test reads the root Dockerfile's BAMBU_STUDIO_VERSION (#6273). Core's fleet
# reads test reads test-fixtures/fleet/approved-reads.json (#11996).
set -euo pipefail
if grep -qE '^(Dockerfile$|go\.work(\.sum)?$|vendor/|tools/go/|backend/scadbuddy/migrations(_agent)?/|backend/scadbuddy/filament/shopping\.py$|backend/scadbuddy/bambuddy/filament_ids\.json$|backend/scadbuddy/(entities|crud)/shared/|backend/tests/fixtures/((event-stream|auth|plugin-seal|workspace-seal|blob-upload|pack-dir|preset-fork|preset-use|python-json|activity-title|fetch-grant|assistant-cost|filament-preset|secret|payload|subject|approval-hash|response-hash|pending-input|device-assertion|cost-refusal|unstorable|camera-presign-seal|camera-footage-seal|still-url|entity-history)-vectors|unknown-tray-vectors|unknown-trays-block)\.json$|docs/inventory-model/|scripts/generate-go-client\.(sh|jq)$|\.github/scripts/generate-go-client-jq\.test\.sh$|\.github/workflows/(ci|go-module-ci)\.yml$|\.github/scripts/select-go(\.test)?\.sh$|\.github/scripts/changed-paths\.sh$|agent/test/fixtures/(rate-limit-reset|hosted-plugin-hash)-vectors\.json$|test-fixtures/plugin-package/|test-fixtures/filament/(preset-wire|tag-uid-vectors)\.json$|test-fixtures/fleet/approved-reads\.json$|test-fixtures/inventory/invoice-text-wire\.json$|app/ScadBuddy\.Tests/fixtures/notices\.json$)'; then
  echo true
else
  echo false
fi
