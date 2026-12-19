package platedocs

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/jsonv"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/libraryrun"
)

const editBody = `{"source":{"output_id":"out-1"},"ops":[{"op":"delete","ids":["o2"]}]}`

var person = auth.Caller{Kind: auth.KindPerson, Principal: "user:issuer#alice"}

// post is method POST of path with body, as caller, through the area's routes.
func post(starter libraryrun.Starter, caller auth.Caller, path, key, body string) *httptest.ResponseRecorder {
	mux := http.NewServeMux()
	for _, p := range Public(fakeSources{}, &fakeBlobs{rows: map[string][]byte{}}, starter) {
		mux.Handle(p.Pattern, p.Handler)
	}
	req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
	if key != "" {
		req.Header.Set("Idempotency-Key", key)
	}
	req = req.WithContext(auth.WithCaller(req.Context(), caller))
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	return rec
}

// answering is a starter that records each write and answers with answer.
func answering(answer func(libraryrun.Write) (json.RawMessage, error)) *fakeStarter {
	return &fakeStarter{answer: answer}
}

func saved(w libraryrun.Write) (json.RawMessage, error) {
	id, _ := w.Input.Text("output_id")
	return json.RawMessage(`{"output_id":"` + id + `","warnings":[]}`), nil
}

func TestASaveRunsTheActivityUnderAnIdOfTheCallerKeyAndBody(t *testing.T) {
	starter := answering(saved)

	first := post(starter, person, editsPath, "k1", editBody)
	again := post(starter, person, editsPath, "k1", editBody)
	other := post(starter, person, editsPath, "k1", `{"source":{"output_id":"out-1"},"ops":[]}`)
	someone := post(starter, auth.Caller{Kind: auth.KindPerson, Principal: "user:issuer#bob"}, editsPath, "k1", editBody)

	if first.Code != http.StatusCreated {
		t.Fatalf("%d %s", first.Code, first.Body)
	}
	ids := make([]string, 0, 4)
	for _, w := range starter.writes {
		id, _ := w.Input.Text("output_id")
		if w.Activity != editActivity || w.WorkflowID != "plate-edit-"+id || len(id) != 32 {
			t.Fatalf("write %+v", w)
		}
		ids = append(ids, id)
	}
	if ids[0] != ids[1] || ids[0] == ids[2] || ids[0] == ids[3] {
		t.Fatalf("ids %v: a resend shares its id, another body or caller does not", ids)
	}
	actor, _ := starter.writes[0].Input.Text("actor")
	if actor != person.Principal {
		t.Fatalf("actor %q", actor)
	}
	if !starter.writes[0].Input.Has("ops") || !starter.writes[0].Input.Has("source") {
		t.Fatalf("input %s", jsonv.Dumps(starter.writes[0].Input))
	}
	var answer struct {
		OutputID string `json:"output_id"`
	}
	if err := json.Unmarshal(first.Body.Bytes(), &answer); err != nil || answer.OutputID != ids[0] {
		t.Fatalf("%s", first.Body)
	}
	if again.Code != http.StatusCreated || other.Code != http.StatusCreated || someone.Code != http.StatusCreated {
		t.Fatalf("%d %d %d", again.Code, other.Code, someone.Code)
	}
}

func TestACheckRunsTheCheckActivityWithNoKey(t *testing.T) {
	starter := answering(func(libraryrun.Write) (json.RawMessage, error) {
		return json.RawMessage(`{"warnings":[{"kind":"unknown_setting"}]}`), nil
	})

	rec := post(starter, person, checkPath, "", editBody)

	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "unknown_setting") {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	w := starter.writes[0]
	if w.Activity != checkActivity || !strings.HasPrefix(w.WorkflowID, "plate-edit-check-") || w.Input.Has("output_id") {
		t.Fatalf("write %+v", w)
	}
}

func TestTheEditsRequestProblems(t *testing.T) {
	starter := answering(saved)
	for _, c := range []struct {
		name, path, key, body string
		status                int
		code                  string
	}{
		{"no key", editsPath, "", editBody, http.StatusPreconditionRequired, ""},
		{"a long key", editsPath, strings.Repeat("k", maxKeyChars+1), editBody, http.StatusUnprocessableEntity, invalidInput},
		{"not an object", editsPath, "k", `[]`, http.StatusUnprocessableEntity, invalidInput},
		{"not JSON", checkPath, "", `{`, http.StatusUnprocessableEntity, invalidInput},
		{"an output id", editsPath, "k", `{"output_id":"x","ops":[]}`, http.StatusUnprocessableEntity, serverOwnedKeys},
		{"an actor", editsPath, "k", `{"actor":"x","ops":[]}`, http.StatusUnprocessableEntity, serverOwnedKeys},
		{"too large", checkPath, "", `{"ops":"` + strings.Repeat("x", EditBodyLimit) + `"}`, http.StatusRequestEntityTooLarge, invalidInput},
	} {
		t.Run(c.name, func(t *testing.T) {
			rec := post(starter, person, c.path, c.key, c.body)
			if rec.Code != c.status {
				t.Fatalf("%d %s", rec.Code, rec.Body)
			}
			if c.code != "" && code(t, rec) != c.code {
				t.Fatalf("%s", rec.Body)
			}
		})
	}
	if len(starter.writes) != 0 {
		t.Fatalf("a refused request ran %d activities", len(starter.writes))
	}
}

func TestTheActivitysFailuresAreProblems(t *testing.T) {
	for _, c := range []struct {
		name   string
		err    error
		status int
		code   string
	}{
		{"no output", &libraryrun.Failure{Type: outputNotFound, Message: "no output"}, http.StatusNotFound, outputNotFound},
		{"an op", &libraryrun.Failure{Type: opRefused, Message: "operation 1: no object o9"}, http.StatusUnprocessableEntity, opRefused},
		{"no slug", &libraryrun.Failure{Type: slugRequired, Message: "m"}, http.StatusUnprocessableEntity, slugRequired},
		{"no model", &libraryrun.Failure{Type: modelNotFound, Message: "m"}, http.StatusNotFound, modelNotFound},
		{"no item", &libraryrun.Failure{Type: itemNotFound, Message: "m"}, http.StatusNotFound, itemNotFound},
		{"document gone", &libraryrun.Failure{Type: documentPending, Message: "m"}, http.StatusServiceUnavailable, documentPending},
		{"bad input", &libraryrun.Failure{Type: invalidInput, Message: "ops.0: m"}, http.StatusUnprocessableEntity, invalidInput},
		{"timed out", &libraryrun.Failure{Type: libraryrun.TimeoutFailure}, http.StatusServiceUnavailable, editPending},
		{"no answer", context.DeadlineExceeded, http.StatusServiceUnavailable, editPending},
		{"unknown", &libraryrun.Failure{Type: "KeyError", Message: "m"}, http.StatusInternalServerError, ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			starter := answering(func(libraryrun.Write) (json.RawMessage, error) { return nil, c.err })
			rec := post(starter, person, editsPath, "k", editBody)
			if rec.Code != c.status {
				t.Fatalf("%d %s", rec.Code, rec.Body)
			}
			if c.code != "" && code(t, rec) != c.code {
				t.Fatalf("%s", rec.Body)
			}
		})
	}
}

func TestAnOrderRefusalNamesItsRefusal(t *testing.T) {
	starter := answering(func(libraryrun.Write) (json.RawMessage, error) {
		return nil, &libraryrun.Failure{Type: orderRefused, Message: "a custom item has no design", Detail: json.RawMessage(`"item_custom"`)}
	})

	rec := post(starter, person, editsPath, "k", editBody)

	var problem struct {
		Code, Refusal, Detail string
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &problem); err != nil || rec.Code != http.StatusConflict ||
		problem.Code != orderRefused || problem.Refusal != "item_custom" || problem.Detail != "a custom item has no design" {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
}

func TestNoTemporalAnswersWritesNotConfigured(t *testing.T) {
	for _, path := range []string{editsPath, checkPath} {
		rec := post(nil, person, path, "k", editBody)
		if rec.Code != http.StatusServiceUnavailable || code(t, rec) != writesNotConfigured {
			t.Fatalf("%s: %d %s", path, rec.Code, rec.Body)
		}
	}
}

// The edits take the callers POST /outputs/arrange takes: class api, which refuses a
// storefront credential (it holds no api scope).
func TestAStorefrontCredentialIsRefused(t *testing.T) {
	storefront := auth.Caller{Kind: auth.KindService, Service: &auth.Service{Caller: "storefront", Scopes: []string{"crud.storefront"}}}
	for _, p := range editPublic(nil) {
		if p.Route.Class != "api" {
			t.Fatalf("%s is class %q", p.Pattern, p.Route.Class)
		}
		if got := auth.WouldRefuse(p.Route.Class, storefront, true, true, http.MethodPost, nil); got != auth.OutOfScope {
			t.Fatalf("%s: a storefront credential gets %q", p.Pattern, got)
		}
		if got := auth.WouldRefuse(p.Route.Class, person, true, true, http.MethodPost, nil); got != "" {
			t.Fatalf("%s: a person gets %q", p.Pattern, got)
		}
	}
}
