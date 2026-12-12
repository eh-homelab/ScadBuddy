package filamentpresets

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/jsonv"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/libraryrun"
)

// The process presets' activities (filament/process_presets.py SYSTEM_LIST_ACTIVITY and
// FROM_SYSTEM_ACTIVITY). systemListBound is how long the list may take to read the profile tree.
const (
	systemListActivity = "filament_preset_system_list"
	fromSystemActivity = "filament_preset_from_system"
	systemListBound    = 30 * time.Second

	// processKind is the kind the system list takes; a copy also takes filamentKind
	// (plan #9992 ruling 16).
	processKind  = "process"
	filamentKind = "filament"
)

// systemPending is the 503 detail of a list that did not answer: it takes no key.
const systemPending = "The list did not answer in time. Try again."

// systemPreset is one row of the list: a Bambu Studio process preset and its printers.
type systemPreset struct {
	Name               string   `json:"name"`
	CompatiblePrinters []string `json:"compatible_printers"`
}

// systemList answers Bambu Studio's process presets, from the activity
// filament_preset_system_list. It names no preset, so its run id is random.
func (x *writer) systemList(w http.ResponseWriter, r *http.Request) {
	if x.starter == nil {
		writeCode(w, r, writesNotConfigured)
		return
	}
	if r.URL.Query().Get("kind") != processKind {
		refuse(w, r, &refusal{code: invalidInput, detail: "kind is process"})
		return
	}
	var suffix [16]byte
	if _, err := rand.Read(suffix[:]); err != nil {
		failed(w, r, err)
		return
	}
	write := Write{
		WorkflowID: "filament-preset-system-list-" + hex.EncodeToString(suffix[:]),
		Activity:   systemListActivity,
		Input:      jsonv.Object{{Key: "kind", Value: processKind}},
	}
	result, ok := x.run(w, r, write, systemListBound, systemPending)
	if !ok {
		return
	}
	var rows []systemPreset
	if err := json.Unmarshal(result, &rows); err != nil {
		unreadable(w, r, result)
		return
	}
	if rows == nil {
		rows = []systemPreset{}
	}
	for i := range rows {
		if rows[i].CompatiblePrinters == nil {
			rows[i].CompatiblePrinters = []string{}
		}
	}
	answer(w, r, rows)
}

// fromSystem makes a manual filament or process preset over a Bambu Studio one of its kind,
// as process_presets.py PresetFromSystemInput takes it, and answers as a copy does.
func (x *writer) fromSystem(w http.ResponseWriter, r *http.Request) {
	key, body, ok := x.beginBody(w, r, true)
	if !ok {
		return
	}
	kind, _ := body.Get("kind")
	if kind != processKind && kind != filamentKind {
		refuse(w, r, &refusal{code: invalidInput, detail: "kind is filament or process"})
		return
	}
	system, _ := body.Get("system_name")
	systemName, isText := system.(string)
	if !isText {
		refuse(w, r, &refusal{code: invalidInput, detail: "system_name: the field is required, as a string"})
		return
	}
	if n := utf8.RuneCountInString(systemName); n < 1 || n > maxName {
		refuse(w, r, &refusal{code: invalidInput, detail: "system_name: 1 to 200 characters"})
		return
	}
	name, bad := nameOf(body, true)
	if bad != nil {
		refuse(w, r, bad)
		return
	}
	if text, _ := name.(string); strings.TrimSpace(text) == systemName {
		refuse(w, r, &refusal{code: invalidInput, detail: "the name is the system preset's own name"})
		return
	}
	input := jsonv.Object{{Key: "kind", Value: kind}, {Key: "system_name", Value: systemName}, {Key: "name", Value: name}}
	input, bad = withMessage(input, body)
	if bad != nil {
		refuse(w, r, bad)
		return
	}
	caller := libraryrun.Actor(auth.CallerOf(r.Context()))
	input = append(input, jsonv.Member{Key: "actor", Value: caller}, jsonv.Member{Key: "idempotency_key", Value: key})
	write := Write{WorkflowID: keyedID("from-system", caller, key, 0, input), Activity: fromSystemActivity, Input: input}
	result, ok := x.run(w, r, write, writeMirrorBound, "")
	if !ok {
		return
	}
	var out struct {
		PresetID int64 `json:"preset_id"`
	}
	if err := json.Unmarshal(result, &out); err != nil || out.PresetID <= 0 {
		unreadable(w, r, result)
		return
	}
	answerDetail(w, r, x.pool, x.blobs, out.PresetID, http.StatusCreated)
}
