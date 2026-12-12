package filamentpresets

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/jsonv"
)

func TestSystemListStartsItsActivity(t *testing.T) {
	e := newEnv(t)
	want := `[{"name":"0.20mm Standard @BBL H2C","compatible_printers":["Bambu Lab H2C 0.4 nozzle"]},{"name":"0.28mm Extra Draft","compatible_printers":[]}]`
	e.starter.answer = func(Write) (json.RawMessage, error) { return json.RawMessage(want), nil }
	before := time.Now()
	status, _, body := e.get(systemListPath + "?kind=process")
	after := time.Now()
	if status != http.StatusOK || jsonv.Dumps(body) != want {
		t.Fatalf("%d %s", status, jsonv.Dumps(body))
	}
	e.get(systemListPath + "?kind=process")
	writes := e.starter.started()
	if len(writes) != 2 {
		t.Fatalf("%d writes", len(writes))
	}
	w := writes[0]
	if w.Activity != "filament_preset_system_list" || jsonv.Dumps(w.Input) != `{"kind":"process"}` || w.Timeout != 60*time.Second {
		t.Errorf("%s %s %s", w.Activity, jsonv.Dumps(w.Input), w.Timeout)
	}
	id := regexp.MustCompile(`^filament-preset-system-list-[0-9a-f]{32}$`)
	if !id.MatchString(w.WorkflowID) || !id.MatchString(writes[1].WorkflowID) || w.WorkflowID == writes[1].WorkflowID {
		t.Errorf("workflow ids %s, %s", w.WorkflowID, writes[1].WorkflowID)
	}
	e.starter.mu.Lock()
	defer e.starter.mu.Unlock()
	if limit := 70 * time.Second; e.starter.deadlines[0].Before(before.Add(limit)) || e.starter.deadlines[0].After(after.Add(limit)) {
		t.Errorf("the list waits until %s", e.starter.deadlines[0])
	}
}

func TestSystemListRefusesAnotherKind(t *testing.T) {
	e := newEnv(t)
	for _, query := range []string{"", "?kind=filament", "?kind=", "?kind=Process"} {
		status, _, body := e.get(systemListPath + query)
		problem, _ := body.(jsonv.Object)
		if status != http.StatusUnprocessableEntity || code(problem) != invalidInput {
			t.Errorf("%q: %d %s", query, status, jsonv.Dumps(body))
		}
	}
	if n := len(e.starter.started()); n != 0 {
		t.Errorf("%d writes started", n)
	}
}

func TestFromSystemStartsItsActivity(t *testing.T) {
	e := newEnv(t)
	made := e.processPreset("Mine", `{"name":"Mine","inherits":"0.20mm Standard @BBL H2C"}`)
	e.starter.answer = written(made, 1, true)
	status, detail := e.send(person, http.MethodPost, fromSystemPath, "s1",
		`{"kind":"process","system_name":"0.20mm Standard @BBL H2C","name":"Mine","message":"Start from Bambu's"}`)
	if status != http.StatusCreated || number(detail, "id") != fmt.Sprint(made) || field(detail, "kind") != "process" {
		t.Fatalf("%d %s", status, jsonv.Dumps(detail))
	}
	writes := e.starter.started()
	if len(writes) != 1 {
		t.Fatalf("%d writes", len(writes))
	}
	want := `{"kind":"process","system_name":"0.20mm Standard @BBL H2C","name":"Mine","message":"Start from Bambu's","actor":"user:test#ann","idempotency_key":"s1"}`
	w := writes[0]
	if w.Activity != "filament_preset_from_system" || jsonv.Dumps(w.Input) != want || w.Timeout != 60*time.Second {
		t.Errorf("%s %s %s", w.Activity, jsonv.Dumps(w.Input), w.Timeout)
	}
	sum := sha256.Sum256(fmt.Appendf(nil, "user:test#ann\x1fs1\x1f0\x1f%s", want))
	if wid := "filament-preset-from-system-" + hex.EncodeToString(sum[:]); w.WorkflowID != wid {
		t.Errorf("workflow %s, want %s", w.WorkflowID, wid)
	}
	e.send(person, http.MethodPost, fromSystemPath, "s2", `{"kind":"process","system_name":"X","name":"Mine","message":null}`)
	if want := `{"kind":"process","system_name":"X","name":"Mine","actor":"user:test#ann","idempotency_key":"s2"}`; jsonv.Dumps(e.starter.started()[1].Input) != want {
		t.Errorf("no message: %s", jsonv.Dumps(e.starter.started()[1].Input))
	}
}

// Plan #9992 ruling 16: a copy of a Bambu system filament preset goes to the same activity,
// with kind filament.
func TestFromSystemTakesFilament(t *testing.T) {
	e := newEnv(t)
	made := e.preset("manual", "My PLA", `{"name":"My PLA","inherits":"Bambu PLA Basic @BBL H2C"}`)
	e.starter.answer = written(made, 1, true)
	status, detail := e.send(person, http.MethodPost, fromSystemPath, "f1",
		`{"kind":"filament","system_name":"Bambu PLA Basic @BBL H2C","name":"My PLA"}`)
	if status != http.StatusCreated || number(detail, "id") != fmt.Sprint(made) || field(detail, "kind") != "filament" {
		t.Fatalf("%d %s", status, jsonv.Dumps(detail))
	}
	writes := e.starter.started()
	want := `{"kind":"filament","system_name":"Bambu PLA Basic @BBL H2C","name":"My PLA","actor":"user:test#ann","idempotency_key":"f1"}`
	if len(writes) != 1 || writes[0].Activity != "filament_preset_from_system" || jsonv.Dumps(writes[0].Input) != want {
		t.Fatalf("%+v", writes)
	}
	status, problem := e.send(person, http.MethodPost, fromSystemPath, "f2", `{"kind":"machine","system_name":"X","name":"Mine"}`)
	if detail, _ := problem.Get("detail"); status != http.StatusUnprocessableEntity || detail != "kind is filament or process" {
		t.Errorf("%d %s", status, jsonv.Dumps(problem))
	}
}

func TestFromSystemRefusesTheSystemName(t *testing.T) {
	e := newEnv(t)
	for _, c := range []struct{ name, body string }{
		{"the same name", `{"kind":"process","system_name":"0.20mm","name":"0.20mm"}`},
		{"no kind", `{"system_name":"0.20mm","name":"Mine"}`},
		{"another kind", `{"kind":"machine","system_name":"0.20mm","name":"Mine"}`},
		{"no system name", `{"kind":"process","name":"Mine"}`},
		{"an empty system name", `{"kind":"process","system_name":"","name":"Mine"}`},
		{"a number", `{"kind":"process","system_name":1,"name":"Mine"}`},
		{"a long system name", `{"kind":"process","system_name":"` + strings.Repeat("é", 201) + `","name":"Mine"}`},
		{"no name", `{"kind":"process","system_name":"0.20mm"}`},
		{"a blank name", `{"kind":"process","system_name":"0.20mm","name":"  "}`},
		{"a bad message", `{"kind":"process","system_name":"0.20mm","name":"Mine","message":1}`},
		{"no object", `[]`},
	} {
		status, problem := e.send(person, http.MethodPost, fromSystemPath, "k", c.body)
		if status != http.StatusUnprocessableEntity || code(problem) != invalidInput {
			t.Errorf("%s: %d %s", c.name, status, jsonv.Dumps(problem))
		}
	}
	_, problem := e.send(person, http.MethodPost, fromSystemPath, "k", `{"kind":"process","system_name":"0.20mm","name":"0.20mm"}`)
	if detail, _ := problem.Get("detail"); detail != "the name is the system preset's own name" {
		t.Errorf("detail %v", detail)
	}
	if n := len(e.starter.started()); n != 0 {
		t.Errorf("%d writes started", n)
	}
}

func TestFromSystemNeedsAKey(t *testing.T) {
	e := newEnv(t)
	status, problem := e.send(person, http.MethodPost, fromSystemPath, "", `{"kind":"process","system_name":"0.20mm","name":"Mine"}`)
	kind, _ := problem.Text("type")
	if status != http.StatusPreconditionRequired || kind != keyRequiredProblem {
		t.Errorf("%d %s", status, jsonv.Dumps(problem))
	}
	if n := len(e.starter.started()); n != 0 {
		t.Errorf("%d writes started", n)
	}
}

func TestNoSystemPresetsAndSystemPresetNotFoundAreTheirProblems(t *testing.T) {
	e := newEnv(t)
	for _, c := range []struct {
		failure string
		status  int
	}{
		{"no_system_presets", http.StatusServiceUnavailable},
		{"system_preset_not_found", http.StatusNotFound},
	} {
		message := "the activity's words for " + c.failure
		e.starter.answer = func(Write) (json.RawMessage, error) {
			return nil, &Failure{Type: c.failure, Message: message}
		}
		status, problem := e.send(person, http.MethodPost, fromSystemPath, "k", `{"kind":"process","system_name":"X","name":"Mine"}`)
		if detail, _ := problem.Get("detail"); status != c.status || code(problem) != c.failure || detail != message {
			t.Errorf("copy %s: %d %s", c.failure, status, jsonv.Dumps(problem))
		}
	}
	e.starter.answer = func(Write) (json.RawMessage, error) {
		return nil, &Failure{Type: "no_system_presets", Message: "the activity's words"}
	}
	status, _, body := e.get(systemListPath + "?kind=process")
	problem, _ := body.(jsonv.Object)
	if detail, _ := problem.Get("detail"); status != http.StatusServiceUnavailable || code(problem) != "no_system_presets" || detail != "the activity's words" {
		t.Errorf("list: %d %s", status, jsonv.Dumps(body))
	}
}

func TestKindMismatchIs409(t *testing.T) {
	e := newEnv(t)
	id := e.preset("manual", "PLA", `{"name":"PLA"}`)
	e.starter.answer = func(Write) (json.RawMessage, error) {
		return nil, &Failure{Type: "kind_mismatch", Message: "filament preset 2 is a process preset"}
	}
	status, problem := e.send(person, http.MethodPost, fmt.Sprintf("%s/%d/rebase", listPath, id), "k", `{"base_id":2,"expected_version":1}`)
	if detail, _ := problem.Get("detail"); status != http.StatusConflict || code(problem) != "kind_mismatch" || detail != "filament preset 2 is a process preset" {
		t.Errorf("%d %s", status, jsonv.Dumps(problem))
	}
}

func TestNotMirroredServesTheActivitysMessage(t *testing.T) {
	e := newEnv(t)
	id := e.preset("manual", "PLA", `{"name":"PLA"}`)
	e.starter.answer = func(Write) (json.RawMessage, error) {
		return nil, &Failure{Type: "not_mirrored", Message: "filament preset 1 is a process preset"}
	}
	status, problem := e.send(person, http.MethodPost, fmt.Sprintf("%s/%d/mirror", listPath, id), "", ``)
	if detail, _ := problem.Get("detail"); status != http.StatusConflict || code(problem) != "not_mirrored" || detail != "filament preset 1 is a process preset" {
		t.Errorf("%d %s", status, jsonv.Dumps(problem))
	}
}

func TestTheSystemRoutesAnswer503WithoutTemporal(t *testing.T) {
	e := newEnvWith(t, nil)
	status, _, body := e.get(systemListPath + "?kind=process")
	problem, _ := body.(jsonv.Object)
	if status != http.StatusServiceUnavailable || code(problem) != writesNotConfigured {
		t.Errorf("list: %d %s", status, jsonv.Dumps(body))
	}
	status, problem = e.send(person, http.MethodPost, fromSystemPath, "k", `{"kind":"process","system_name":"X","name":"Mine"}`)
	if status != http.StatusServiceUnavailable || code(problem) != writesNotConfigured {
		t.Errorf("copy: %d %s", status, jsonv.Dumps(problem))
	}
	status, problem = e.send(person, http.MethodPost, fromSystemPath, "", `{}`)
	if status != http.StatusServiceUnavailable || code(problem) != writesNotConfigured {
		t.Errorf("copy with no key: %d %s", status, jsonv.Dumps(problem))
	}
}

func TestTheSystemPathIsNotAPresetID(t *testing.T) {
	e := newEnv(t)
	e.starter.answer = func(Write) (json.RawMessage, error) { return json.RawMessage(`[]`), nil }
	status, _, body := e.get(systemListPath + "?kind=process")
	if status != http.StatusOK || jsonv.Dumps(body) != "[]" {
		t.Errorf("%d %s", status, jsonv.Dumps(body))
	}
	if n := len(e.starter.started()); n != 1 {
		t.Errorf("%d writes started", n)
	}
}
