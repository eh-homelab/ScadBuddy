package filamentpresets

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/jsonv"
)

func TestForkStartsItsActivity(t *testing.T) {
	e := newEnv(t)
	base := e.preset("3dfp", "PLA", `{"name":"PLA"}`)
	fork := e.preset("manual", "Mine", `{"name":"Mine"}`)
	e.starter.answer = written(fork, 1, true)
	path := fmt.Sprintf("%s/%d/fork", listPath, base)
	before := time.Now()
	status, detail := e.send(person, http.MethodPost, path, "f1", `{"message":"Hotter for silk","name":"Mine"}`)
	after := time.Now()
	if status != http.StatusCreated || number(detail, "id") != fmt.Sprint(fork) {
		t.Fatalf("%d %s", status, jsonv.Dumps(detail))
	}
	sameKeys(t, "fork", detail, member(wire(t), "detail"))
	e.send(person, http.MethodPost, path, "f2", `{"name":"Mine","message":null}`)
	writes := e.starter.started()
	if len(writes) != 2 {
		t.Fatalf("%d writes", len(writes))
	}
	want := fmt.Sprintf(`{"preset_id":%d,"name":"Mine","message":"Hotter for silk","actor":"user:test#ann","idempotency_key":"f1"}`, base)
	w := writes[0]
	if w.Activity != "filament_preset_fork" || jsonv.Dumps(w.Input) != want || w.Timeout != 60*time.Second {
		t.Errorf("%s %s %s", w.Activity, jsonv.Dumps(w.Input), w.Timeout)
	}
	sum := sha256.Sum256(fmt.Appendf(nil, "user:test#ann\x1ff1\x1f%d\x1f%s", base, want))
	if wid := "filament-preset-fork-" + hex.EncodeToString(sum[:]); w.WorkflowID != wid {
		t.Errorf("workflow %s, want %s", w.WorkflowID, wid)
	}
	if want := fmt.Sprintf(`{"preset_id":%d,"name":"Mine","actor":"user:test#ann","idempotency_key":"f2"}`, base); jsonv.Dumps(writes[1].Input) != want {
		t.Errorf("no message: %s", jsonv.Dumps(writes[1].Input))
	}
	e.starter.mu.Lock()
	defer e.starter.mu.Unlock()
	if limit := 70 * time.Second; e.starter.deadlines[0].Before(before.Add(limit)) || e.starter.deadlines[0].After(after.Add(limit)) {
		t.Errorf("the fork waits until %s", e.starter.deadlines[0])
	}
}

func TestForkPassesTheTypeOnlyWhenSent(t *testing.T) {
	e := newEnv(t)
	base := e.preset("3dfp", "PLA", `{"name":"PLA"}`)
	fork := e.preset("manual", "Mine", `{"name":"Mine"}`)
	e.starter.answer = written(fork, 1, true)
	path := fmt.Sprintf("%s/%d/fork", listPath, base)
	const typeID = "2f1b7c9e-4d3a-4b5c-8e6f-0a1b2c3d4e5f"
	e.send(person, http.MethodPost, path, "t1", `{"name":"Mine","type_id":"`+typeID+`"}`)
	e.send(person, http.MethodPost, path, "t2", `{"name":"Mine","type_id":null}`)
	writes := e.starter.started()
	if len(writes) != 2 {
		t.Fatalf("%d writes", len(writes))
	}
	want := fmt.Sprintf(`{"preset_id":%d,"name":"Mine","type_id":"%s","actor":"user:test#ann","idempotency_key":"t1"}`, base, typeID)
	if got := jsonv.Dumps(writes[0].Input); got != want {
		t.Errorf("with a type: %s", got)
	}
	if want := fmt.Sprintf(`{"preset_id":%d,"name":"Mine","actor":"user:test#ann","idempotency_key":"t2"}`, base); jsonv.Dumps(writes[1].Input) != want {
		t.Errorf("null type: %s", jsonv.Dumps(writes[1].Input))
	}
	for _, body := range []string{`{"name":"Mine","type_id":"nope"}`, `{"name":"Mine","type_id":1}`} {
		if status, problem := e.send(person, http.MethodPost, path, "t3", body); status != http.StatusUnprocessableEntity || code(problem) != invalidInput {
			t.Errorf("%s: %d %s", body, status, jsonv.Dumps(problem))
		}
	}
}

func TestForkRefusesABadBody(t *testing.T) {
	e := newEnv(t)
	id := e.preset("3dfp", "PLA", `{"name":"PLA"}`)
	path := fmt.Sprintf("%s/%d/fork", listPath, id)
	for _, body := range []string{`{}`, `{"name":"  "}`, `{"name":1}`, `{"name":"Mine","message":""}`, `[]`, `{`} {
		if status, problem := e.send(person, http.MethodPost, path, "k", body); status != http.StatusUnprocessableEntity || code(problem) != invalidInput {
			t.Errorf("%s: %d %s", body, status, jsonv.Dumps(problem))
		}
	}
	status, problem := e.send(person, http.MethodPost, path, "", `{"name":"Mine"}`)
	if kind, _ := problem.Text("type"); status != http.StatusPreconditionRequired || kind != keyRequiredProblem {
		t.Errorf("no key: %d %s", status, jsonv.Dumps(problem))
	}
	if n := len(e.starter.started()); n != 0 {
		t.Errorf("%d writes started", n)
	}
}

func TestPullPassesTakeBaseOnlyWhenSent(t *testing.T) {
	e := newEnv(t)
	id := e.preset("manual", "Mine", `{"name":"Mine"}`)
	e.starter.answer = written(id, 3, true)
	path := fmt.Sprintf("%s/%d/pull", listPath, id)
	status, edited := e.send(person, http.MethodPost, path, "p1",
		`{"take_base":["nozzle_temperature","fan_max_speed"],"base_version":4,"expected_version":2,"message":"Pull"}`)
	if changed, _ := edited.Get("changed"); status != http.StatusOK || changed != true || number(field(edited, "preset"), "id") != fmt.Sprint(id) {
		t.Fatalf("%d %s", status, jsonv.Dumps(edited))
	}
	e.send(person, http.MethodPost, path, "p2", `{"expected_version":2,"base_version":4}`)
	e.send(person, http.MethodPost, path, "p3", `{"expected_version":2,"base_version":4,"take_base":null}`)
	e.send(person, http.MethodPost, path, "p4", `{"expected_version":2,"base_version":4,"take_base":[]}`)
	writes := e.starter.started()
	if len(writes) != 4 {
		t.Fatalf("%d writes", len(writes))
	}
	want := fmt.Sprintf(`{"preset_id":%d,"expected_version":2,"base_version":4,"take_base":["nozzle_temperature","fan_max_speed"],"message":"Pull","actor":"user:test#ann","idempotency_key":"p1"}`, id)
	w := writes[0]
	if w.Activity != "filament_preset_pull" || jsonv.Dumps(w.Input) != want || w.Timeout != 60*time.Second {
		t.Errorf("%s %s %s", w.Activity, jsonv.Dumps(w.Input), w.Timeout)
	}
	sum := sha256.Sum256(fmt.Appendf(nil, "user:test#ann\x1fp1\x1f%d\x1f%s", id, want))
	if wid := "filament-preset-pull-" + hex.EncodeToString(sum[:]); w.WorkflowID != wid {
		t.Errorf("workflow %s, want %s", w.WorkflowID, wid)
	}
	for i, key := range []string{"p2", "p3", "p4"} {
		if want := fmt.Sprintf(`{"preset_id":%d,"expected_version":2,"base_version":4,"actor":"user:test#ann","idempotency_key":"%s"}`, id, key); jsonv.Dumps(writes[i+1].Input) != want {
			t.Errorf("%s: %s", key, jsonv.Dumps(writes[i+1].Input))
		}
	}
}

func TestPullRefusesATakeBaseThatIsNotAListOfKeys(t *testing.T) {
	e := newEnv(t)
	id := e.preset("manual", "Mine", `{"name":"Mine"}`)
	path := fmt.Sprintf("%s/%d/pull", listPath, id)
	many := make([]string, 0, maxEditKeys+1)
	for i := range maxEditKeys + 1 {
		many = append(many, fmt.Sprintf(`"k%d"`, i))
	}
	for _, takeBase := range []string{
		`"a"`, `{}`, `1`, `[1]`, `["a",null]`, `[""]`, `["bad key"]`, `["` + strings.Repeat("x", 129) + `"]`,
		`["a","a"]`, `[` + strings.Join(many, ",") + `]`,
	} {
		body := `{"expected_version":1,"base_version":1,"take_base":` + takeBase + `}`
		if status, problem := e.send(person, http.MethodPost, path, "k", body); status != http.StatusUnprocessableEntity || code(problem) != invalidInput {
			t.Errorf("%s: %d %s", takeBase, status, jsonv.Dumps(problem))
		}
	}
	for _, body := range []string{`{"base_version":1}`, `{"expected_version":1}`, `{"expected_version":1,"base_version":0}`,
		`{"expected_version":1,"base_version":"1"}`, `{"expected_version":1,"base_version":1,"message":""}`} {
		if status, problem := e.send(person, http.MethodPost, path, "k", body); status != http.StatusUnprocessableEntity || code(problem) != invalidInput {
			t.Errorf("%s: %d %s", body, status, jsonv.Dumps(problem))
		}
	}
	if n := len(e.starter.started()); n != 0 {
		t.Errorf("%d writes started", n)
	}
	e.starter.answer = written(id, 2, true)
	body := `{"expected_version":1,"base_version":1,"take_base":[` + strings.Join(many[:maxEditKeys], ",") + `]}`
	if status, problem := e.send(person, http.MethodPost, path, "k", body); status != http.StatusOK {
		t.Errorf("%d keys: %d %s", maxEditKeys, status, jsonv.Dumps(problem))
	}
}

func TestDetachAndRebaseStartTheirActivities(t *testing.T) {
	e := newEnv(t)
	id := e.preset("manual", "Mine", `{"name":"Mine"}`)
	e.starter.answer = written(id, 3, true)
	for _, c := range []struct {
		op, body, input string
	}{
		{"detach", `{"message":"Mine now","expected_version":2}`,
			fmt.Sprintf(`{"preset_id":%d,"expected_version":2,"message":"Mine now","actor":"user:test#ann","idempotency_key":"k-detach"}`, id)},
		{"rebase", `{"expected_version":2,"base_id":9,"message":"Onto 9"}`,
			fmt.Sprintf(`{"preset_id":%d,"base_id":9,"expected_version":2,"message":"Onto 9","actor":"user:test#ann","idempotency_key":"k-rebase"}`, id)},
		{"rebase", `{"expected_version":2,"base_id":9}`,
			fmt.Sprintf(`{"preset_id":%d,"base_id":9,"expected_version":2,"actor":"user:test#ann","idempotency_key":"k-rebase"}`, id)},
	} {
		before := len(e.starter.started())
		status, edited := e.send(person, http.MethodPost, fmt.Sprintf("%s/%d/%s", listPath, id, c.op), "k-"+c.op, c.body)
		if changed, _ := edited.Get("changed"); status != http.StatusOK || changed != true || number(field(edited, "preset"), "id") != fmt.Sprint(id) {
			t.Fatalf("%s: %d %s", c.op, status, jsonv.Dumps(edited))
		}
		want := member(wire(t), "edited")
		sameKeys(t, c.op, edited, want)
		writes := e.starter.started()
		if len(writes) != before+1 {
			t.Fatalf("%s: %d writes", c.op, len(writes))
		}
		w := writes[before]
		if w.Activity != "filament_preset_"+c.op || jsonv.Dumps(w.Input) != c.input || w.Timeout != 60*time.Second {
			t.Errorf("%s: %s %s %s", c.op, w.Activity, jsonv.Dumps(w.Input), w.Timeout)
		}
		sum := sha256.Sum256(fmt.Appendf(nil, "user:test#ann\x1fk-%s\x1f%d\x1f%s", c.op, id, c.input))
		if wid := "filament-preset-" + c.op + "-" + hex.EncodeToString(sum[:]); w.WorkflowID != wid {
			t.Errorf("%s: workflow %s, want %s", c.op, w.WorkflowID, wid)
		}
	}
	for _, body := range []string{`{}`, `{"expected_version":0}`, `{"expected_version":1,"message":""}`, `[]`} {
		if status, problem := e.send(person, http.MethodPost, fmt.Sprintf("%s/%d/detach", listPath, id), "k", body); status != http.StatusUnprocessableEntity || code(problem) != invalidInput {
			t.Errorf("detach %s: %d %s", body, status, jsonv.Dumps(problem))
		}
	}
	for _, op := range []string{"pull", "detach", "rebase"} {
		status, problem := e.send(person, http.MethodPost, fmt.Sprintf("%s/%d/%s", listPath, id, op), "", `{"expected_version":1,"base_version":1,"base_id":1}`)
		if kind, _ := problem.Text("type"); status != http.StatusPreconditionRequired || kind != keyRequiredProblem {
			t.Errorf("%s with no key: %d %s", op, status, jsonv.Dumps(problem))
		}
	}
}

func TestRebaseRefusesABaseIDThatIsNotAPositiveInteger(t *testing.T) {
	e := newEnv(t)
	id := e.preset("manual", "Mine", `{"name":"Mine"}`)
	path := fmt.Sprintf("%s/%d/rebase", listPath, id)
	for _, body := range []string{
		`{"expected_version":1}`, `{"base_id":null,"expected_version":1}`, `{"base_id":0,"expected_version":1}`,
		`{"base_id":-1,"expected_version":1}`, `{"base_id":"1","expected_version":1}`, `{"base_id":1.5,"expected_version":1}`,
		`{"base_id":1.0,"expected_version":1}`, `{"base_id":1}`, `{"base_id":1,"expected_version":0}`, `[]`, `{`,
	} {
		if status, problem := e.send(person, http.MethodPost, path, "k", body); status != http.StatusUnprocessableEntity || code(problem) != invalidInput {
			t.Errorf("%s: %d %s", body, status, jsonv.Dumps(problem))
		}
	}
	if n := len(e.starter.started()); n != 0 {
		t.Errorf("%d writes started", n)
	}
}

func TestBaseMovedCarriesTheCurrentBaseVersion(t *testing.T) {
	e := newEnv(t)
	id := e.preset("manual", "Mine", `{"name":"Mine"}`)
	e.starter.answer = func(Write) (json.RawMessage, error) {
		return nil, &Failure{Type: "base_moved", Message: "filament preset 1 is at version 3", Detail: json.RawMessage(`3`)}
	}
	status, problem := e.send(person, http.MethodPost, fmt.Sprintf("%s/%d/pull", listPath, id), "k", `{"expected_version":1,"base_version":2}`)
	got, _ := problem.Get("current_base_version")
	if status != http.StatusConflict || code(problem) != "base_moved" || jsonv.Dumps(got) != "3" {
		t.Errorf("%d %s", status, jsonv.Dumps(problem))
	}
}

func TestKeyInheritedAndNotAConflictCarryTheKey(t *testing.T) {
	e := newEnv(t)
	id := e.preset("manual", "Mine", `{"name":"Mine"}`)
	for _, c := range []struct {
		failure Failure
		method  string
		path    string
		body    string
	}{
		{Failure{Type: "key_inherited", Message: "the fork does not own the key fan_max_speed", Detail: json.RawMessage(`"fan_max_speed"`)},
			http.MethodPatch, fmt.Sprintf("%s/%d", listPath, id), `{"expected_version":1,"unset":["fan_max_speed"]}`},
		{Failure{Type: "not_a_conflict", Message: "the key fan_max_speed is not a conflict", Detail: json.RawMessage(`"fan_max_speed"`)},
			http.MethodPost, fmt.Sprintf("%s/%d/pull", listPath, id), `{"expected_version":1,"base_version":2,"take_base":["fan_max_speed"]}`},
	} {
		failure := c.failure
		e.starter.answer = func(Write) (json.RawMessage, error) { return nil, &failure }
		status, problem := e.send(person, c.method, c.path, "k", c.body)
		got, _ := problem.Get("key")
		if detail, _ := problem.Text("detail"); status != http.StatusUnprocessableEntity || code(problem) != c.failure.Type || got != "fan_max_speed" || detail != c.failure.Message {
			t.Errorf("%s: %d %s", c.failure.Type, status, jsonv.Dumps(problem))
		}
	}
}

func TestTheForkWritesMapTheirFailureTypes(t *testing.T) {
	e := newEnv(t)
	id := e.preset("manual", "Mine", `{"name":"Mine"}`)
	for _, c := range []struct {
		failure Failure
		status  int
	}{
		{Failure{Type: "not_a_fork", Message: "filament preset 1 is not a fork"}, http.StatusConflict},
		{Failure{Type: "cycle", Message: "filament preset 1 is a base of filament preset 2"}, http.StatusConflict},
		{Failure{Type: "depth_exceeded", Message: "a chain of forks holds at most 4 filament presets"}, http.StatusConflict},
		{Failure{Type: "same_base", Message: "filament preset 1 is already the base"}, http.StatusConflict},
		{Failure{Type: "base_not_found", Message: "no filament preset 9"}, http.StatusNotFound},
		{Failure{Type: "type_not_found", Message: "no spool type 2f1b7c9e"}, http.StatusNotFound},
		{Failure{Type: "version_moved", Message: "at 4", Detail: json.RawMessage(`4`)}, http.StatusConflict},
	} {
		failure := c.failure
		e.starter.answer = func(Write) (json.RawMessage, error) { return nil, &failure }
		status, problem := e.send(person, http.MethodPost, fmt.Sprintf("%s/%d/rebase", listPath, id), "k", `{"base_id":9,"expected_version":1}`)
		if detail, _ := problem.Text("detail"); status != c.status || code(problem) != c.failure.Type || detail != c.failure.Message {
			t.Errorf("%s: %d %s", c.failure.Type, status, jsonv.Dumps(problem))
		}
	}
	for _, c := range []string{notAFork, baseMoved, cycle, depthExceeded, sameBase, baseNotFound, keyInherited, notAConflict} {
		if p, ok := problems[c]; !ok || p.detail == "" || strings.Count(p.detail, ". ") > 0 || !strings.HasSuffix(p.detail, ".") {
			t.Errorf("%s: its own detail %q is not one plain sentence", c, p.detail)
		}
	}
}

func TestTheNewWritesAnswer503WithoutTemporal(t *testing.T) {
	e := newEnvWith(t, nil)
	id := e.preset("manual", "Mine", `{"name":"Mine"}`)
	for _, w := range []struct{ op, body string }{
		{"fork", `{"name":"Mine"}`},
		{"pull", `{"expected_version":1,"base_version":1}`},
		{"detach", `{"expected_version":1}`},
		{"rebase", `{"base_id":2,"expected_version":1}`},
	} {
		if status, problem := e.send(person, http.MethodPost, fmt.Sprintf("%s/%d/%s", listPath, id, w.op), "k", w.body); status != http.StatusServiceUnavailable || code(problem) != writesNotConfigured {
			t.Errorf("%s: %d %s", w.op, status, jsonv.Dumps(problem))
		}
	}
}
