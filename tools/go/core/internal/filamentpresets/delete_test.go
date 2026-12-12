package filamentpresets

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/jsonv"
)

// #10123: the delete, and what a deleted preset no longer shows.

func TestDeleteNeedsAKeyAndAnExpectedVersion(t *testing.T) {
	e := newEnv(t)
	id := e.preset("manual", "PLA", `{"name":"PLA"}`)
	path := fmt.Sprintf("%s/%d", listPath, id)
	status, problem := e.send(person, http.MethodDelete, path+"?expected_version=1", "", "")
	if kind, _ := problem.Text("type"); status != http.StatusPreconditionRequired || kind != keyRequiredProblem {
		t.Errorf("no key: %d %s", status, jsonv.Dumps(problem))
	}
	for _, query := range []string{"", "?expected_version=0", "?expected_version=x", "?expected_version=01", "?expected_version=-1"} {
		status, problem := e.send(person, http.MethodDelete, path+query, "k", "")
		if status != http.StatusUnprocessableEntity || code(problem) != invalidInput {
			t.Errorf("%q: %d %s", query, status, jsonv.Dumps(problem))
		}
	}
	if n := len(e.starter.started()); n != 0 {
		t.Errorf("%d writes started", n)
	}
}

func TestDeleteStartsItsActivityAndAnswersTheOutcome(t *testing.T) {
	e := newEnv(t)
	id := e.preset("bambuddy", "PLA", `{"name":"PLA"}`)
	e.starter.answer = func(Write) (json.RawMessage, error) {
		return json.RawMessage(fmt.Sprintf(`{"preset_id":%d,"version":1,"bambuddy":"deleted","commit":"abc123"}`, id)), nil
	}
	status, deleted := e.send(person, http.MethodDelete, fmt.Sprintf("%s/%d?expected_version=1", listPath, id), "d1", "")
	if status != http.StatusOK {
		t.Fatalf("%d %s", status, jsonv.Dumps(deleted))
	}
	want := fmt.Sprintf(`{"preset_id":%d,"ref":"sb-%d","version":1,"bambuddy":"deleted","commit":"abc123"}`, id, id)
	if got := jsonv.Dumps(deleted); got != want {
		t.Errorf("answer %s, want %s", got, want)
	}
	sameKeys(t, "deleted", deleted, member(wire(t), "deleted"))
	writes := e.starter.started()
	if len(writes) != 1 {
		t.Fatalf("%d writes", len(writes))
	}
	w := writes[0]
	input := fmt.Sprintf(`{"preset_id":%d,"expected_version":1,"actor":"user:test#ann","idempotency_key":"d1"}`, id)
	if w.Activity != "filament_preset_delete" || jsonv.Dumps(w.Input) != input || w.Timeout != deleteBound+activityMargin {
		t.Errorf("%s %s %s", w.Activity, jsonv.Dumps(w.Input), w.Timeout)
	}
	sum := sha256.Sum256(fmt.Appendf(nil, "user:test#ann\x1fd1\x1f%d\x1f%s", id, input))
	if wid := "filament-preset-delete-" + hex.EncodeToString(sum[:]); w.WorkflowID != wid {
		t.Errorf("workflow %s, want %s", w.WorkflowID, wid)
	}
}

func TestDeleteMapsItsFailures(t *testing.T) {
	e := newEnv(t)
	id := e.preset("manual", "PLA", `{"name":"PLA"}`)
	usedBy := `{"types":[{"id":"5d0c8f1e-0000-4000-8000-000000010123","code":"PLA-BLUE"}],"spools":[],"slots":[],"forks":[]}`
	for _, c := range []struct {
		failure  Failure
		status   int
		ext      string
		extValue string
	}{
		{failure: Failure{Type: "preset_in_use", Message: "filament preset 1 is in use: types 1", Detail: json.RawMessage(usedBy)},
			status: 409, ext: "used_by", extValue: usedBy},
		{failure: Failure{Type: "version_moved", Message: "at 2", Detail: json.RawMessage(`2`)}, status: 409, ext: "current_version", extValue: "2"},
		{failure: Failure{Type: "bambuddy_failed", Message: "Bambuddy did not delete local preset 11: 403"}, status: 502},
		{failure: Failure{Type: "mirror_busy", Message: "the mirror is sending"}, status: 409},
		{failure: Failure{Type: "preset_busy", Message: "a write holds a table"}, status: 409},
		{failure: Failure{Type: "instance_changed", Message: "reset the links"}, status: 409},
		{failure: Failure{Type: "preset_not_found", Message: "no filament preset 1"}, status: 404},
	} {
		failure := c.failure
		e.starter.answer = func(Write) (json.RawMessage, error) { return nil, &failure }
		status, problem := e.send(person, http.MethodDelete, fmt.Sprintf("%s/%d?expected_version=1", listPath, id), "k-"+c.failure.Type, "")
		if status != c.status || code(problem) != c.failure.Type {
			t.Errorf("%s: %d %s", c.failure.Type, status, jsonv.Dumps(problem))
			continue
		}
		if detail, _ := problem.Text("detail"); detail != c.failure.Message {
			t.Errorf("%s: detail %q", c.failure.Type, detail)
		}
		if c.ext != "" {
			if got, _ := problem.Get(c.ext); jsonv.Dumps(got) != c.extValue {
				t.Errorf("%s: %s %s", c.failure.Type, c.ext, jsonv.Dumps(got))
			}
		}
	}
}

func TestADeletedPresetIsNeitherListedNorRead(t *testing.T) {
	e := newEnv(t)
	base := e.preset("manual", "Base", `{"name":"Base"}`)
	kept := e.preset("manual", "Kept fork", `{"name":"Kept fork"}`)
	gone := e.preset("manual", "Gone fork", `{"name":"Gone fork"}`)
	for _, fork := range []int64{kept, gone} {
		e.exec(`UPDATE filament_presets SET base_id = $2, base_version = 1, own_keys = '{name}' WHERE id = $1`, fork, base)
	}
	e.exec(`UPDATE filament_presets SET deleted_at = now() WHERE id = $1`, gone)

	_, _, listed := e.get(listPath)
	for _, row := range listed.([]any) {
		if number(row, "id") == fmt.Sprint(gone) {
			t.Errorf("the list holds deleted sb-%d", gone)
		}
	}
	for _, path := range []string{fmt.Sprintf("%s/%d", listPath, gone), fmt.Sprintf("%s/%d/diff", listPath, gone)} {
		status, _, problem := e.get(path)
		if status != http.StatusNotFound || code(problem.(jsonv.Object)) != presetNotFound {
			t.Errorf("%s: %d %s", path, status, jsonv.Dumps(problem))
		}
	}
	_, _, detail := e.get(fmt.Sprintf("%s/%d", listPath, base))
	forks := field(detail, "forks").([]any)
	if len(forks) != 1 || number(forks[0], "id") != fmt.Sprint(kept) {
		t.Errorf("forks %s", jsonv.Dumps(forks))
	}
}

func TestUsedBySlotsCountsTheSlotsThatNameThePreset(t *testing.T) {
	e := newEnv(t)
	id := e.preset("manual", "PLA", `{"name":"PLA"}`)
	printer := e.text(`INSERT INTO printers (id, serial, name) VALUES (gen_random_uuid(), 'SN-10123', 'H2C') RETURNING id::text`)
	for tray, ref := range []string{fmt.Sprintf("sb-%d", id), fmt.Sprintf("sb-%d", id), "GFA00"} {
		e.exec(`INSERT INTO printer_slot_presets (printer_id, ams_id, tray_id, preset_id, preset_name)
			VALUES ($1::uuid, 0, $2, $3, 'Shown')`, printer, tray, ref)
	}
	_, _, detail := e.get(fmt.Sprintf("%s/%d", listPath, id))
	if got := number(detail, "used_by_slots"); got != "2" {
		t.Errorf("used_by_slots %s", got)
	}
}
