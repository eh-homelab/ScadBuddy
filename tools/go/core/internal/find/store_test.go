package find

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/authorship"
	"github.com/eh-homelab/ScadBuddy/tools/go/telemetry"
)

var browser = authorship.Actor{Kind: "browser"}

func (s *shop) load(id string) Definition {
	s.t.Helper()
	d, ok, err := Store{Pool: s.pool}.Load(s.t.Context(), id)
	if err != nil || !ok {
		s.t.Fatalf("Load(%q): %v %v", id, ok, err)
	}
	return d
}

func (s *shop) put(id string, d Definition) {
	s.t.Helper()
	if err := (Store{Pool: s.pool}).Put(s.t.Context(), id, d, browser); err != nil {
		s.t.Fatal(err)
	}
}

// sorted is the seed id with another default sort.
func sorted(t *testing.T, id, sort string) Definition {
	t.Helper()
	d, err := Seeds()[id].With(map[string]map[string]any{"rank": {"default_sort": sort}})
	if err != nil {
		t.Fatal(err)
	}
	return d
}

// asJSON is v as the wire and the database hold it.
func asJSON(t *testing.T, v any) string {
	t.Helper()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func TestLoadFallsBackToTheSeed(t *testing.T) {
	s := newShop(t)
	expect(t, asJSON(t, s.load(LoadSpool)), asJSON(t, Seeds()[LoadSpool]))
	if _, ok, err := (Store{Pool: s.pool}).Load(t.Context(), "nope"); ok || err != nil {
		t.Fatalf("an unknown id: %v %v", ok, err)
	}
}

func TestLoadBeforeTheMigrationIsTheSeed(t *testing.T) {
	s := newShop(t)
	s.exec(`DROP TABLE finder_definitions`)
	expect(t, asJSON(t, s.load(TaskScan)), asJSON(t, Seeds()[TaskScan]))
	all, err := (Store{Pool: s.pool}).List(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	expect(t, len(all), len(Seeds()))
}

func TestPutThenResetGivesTheEditThenTheSeed(t *testing.T) {
	s := newShop(t)
	store := Store{Pool: s.pool}
	edit := sorted(t, LoadSpool, SortLastUsed)
	s.put(LoadSpool, edit)
	expect(t, asJSON(t, s.load(LoadSpool)), asJSON(t, edit))
	own := Seeds()[Pick]
	own.ID = ""
	s.put("pick.mine", own)

	all, err := store.List(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	edited := map[string]bool{}
	for _, l := range all {
		edited[l.ID] = l.Edited
	}
	if want := map[string]bool{LoadSpool: true, TaskScan: false, Pick: false, "pick.mine": true}; !reflect.DeepEqual(edited, want) {
		t.Fatalf("edited: %v, want %v", edited, want)
	}

	if had, err := store.Reset(t.Context(), LoadSpool, browser); err != nil || !had {
		t.Fatalf("Reset: %v %v", had, err)
	}
	expect(t, asJSON(t, s.load(LoadSpool)), asJSON(t, Seeds()[LoadSpool]))
}

func TestPutRefusesWhatCannotRun(t *testing.T) {
	s := newShop(t)
	wrongStep := Seeds()[Pick]
	wrongStep.Steps.Search = StepConfig{Handler: "rank.signals"}
	hinted := func(hint any) Definition {
		d := Seeds()[Pick]
		d.Inputs = []Input{{ID: "text", Type: "text", Params: map[string]any{"hint": hint}}}
		return d
	}
	for name, c := range map[string]struct {
		id string
		d  Definition
	}{
		"a handler of another step": {Pick, wrongStep},
		"another id":                {TaskScan, Seeds()[Pick]},
		"a bad id":                  {"Pick", Definition{}},
		"a NUL":                     {Pick, hinted("a\x00b")},
		"a NUL that starts a text":  {Pick, hinted("\x00")},
		"a NUL after a backslash":   {Pick, hinted("a\\\x00")},
		"a NUL after its own text":  {Pick, hinted("\\u0000\x00")},
		"a NUL in a list":           {Pick, hinted([]any{"a", "\x00"})},
		"a NUL in a name":           {Pick, hinted(map[string]any{"\x00": 1})},
	} {
		if got := reason(t, (Store{Pool: s.pool}).Put(t.Context(), c.id, c.d, browser)); got != "definition_invalid" {
			t.Errorf("%s: %q", name, got)
		}
	}
	expect(t, s.one(`SELECT count(*)::text FROM finder_definitions`), "0")
}

// The six characters of a NUL's escape are a text like any other.
func TestPutTakesTheTextOfANULsEscape(t *testing.T) {
	s := newShop(t)
	for _, hint := range []string{`\u0000`, `a\u0000b`, `\\u0000`, `\\\u0000`} {
		d := Seeds()[Pick]
		d.Inputs = []Input{{ID: "text", Type: "text", Params: map[string]any{"hint": hint}}}
		s.put(Pick, d)
		expect(t, s.load(Pick).Inputs[0].Params["hint"], any(hint))
	}
}

func TestARowThatNoLongerRunsGivesTheSeed(t *testing.T) {
	s := newShop(t)
	s.exec(`INSERT INTO finder_definitions (id, body, updated_by)
		VALUES ('pick', '{"steps": {"search": {"handler": "search.gone"}}}', '{"kind": "browser"}'),
		('own', '{}', '{"kind": "browser"}')`)
	expect(t, asJSON(t, s.load(Pick)), asJSON(t, Seeds()[Pick]))
	if _, _, err := (Store{Pool: s.pool}).Load(t.Context(), "own"); !errors.Is(err, ErrCannotRun) {
		t.Fatalf("a definition with no seed and no handler: %v", err)
	}
}

func TestAChangeIsAnEventAndTheSamePutIsNone(t *testing.T) {
	s := newShop(t)
	edit := sorted(t, Pick, SortLastUsed)
	s.put(Pick, edit)
	s.put(Pick, edit)
	if _, err := (Store{Pool: s.pool}).Reset(context.Background(), Pick, browser); err != nil {
		t.Fatal(err)
	}
	expect(t, s.one(`SELECT string_agg(jsonb_typeof(payload->'old') || '>' || jsonb_typeof(payload->'new') || ' '
		|| (payload->'actor'->>'kind') || ' ' || (payload->>'definition_id'), ', ' ORDER BY seq)
		FROM events WHERE kind = 'finder_definition.changed'`), "null>object browser pick, object>null browser pick")
}

func TestDefinitionRoutes(t *testing.T) {
	s := newShop(t)
	s.spool(s.spoolType("10101", "Blue Gray"))
	store := Store{Pool: s.pool}
	gate := auth.NewGate(&auth.Resolver{Pool: s.pool}, auth.Observe, nil)
	mux := http.NewServeMux()
	for _, p := range append(Runner{Pool: s.pool, Defs: store}.Public(), store.Public()...) {
		mux.Handle(p.Pattern, gate.Wrap(p.Route, p.Handler))
	}
	h := (&telemetry.Telemetry{}).Server(mux)
	call := func(method, path, body string) (int, map[string]any) {
		w := httptest.NewRecorder()
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.Header.Set(auth.RequestHeader, "1")
		r.Header.Set("Content-Type", "application/json")
		h.ServeHTTP(w, r)
		var out map[string]any
		_ = json.Unmarshal(w.Body.Bytes(), &out)
		return w.Code, out
	}
	pick := definitionsPath + "/" + Pick

	edit, err := Seeds()[Pick].With(map[string]map[string]any{"group": {"default": ByKind}})
	if err != nil {
		t.Fatal(err)
	}
	status, body := call("PUT", pick, asJSON(t, edit))
	expect(t, status, 200)
	expect(t, body["edited"], any(true))
	_, body = call("GET", pick, "")
	expect(t, body["edited"], any(true))
	_, body = call("GET", definitionsPath, "")
	expect(t, len(body["definitions"].([]any)), len(Seeds()))

	// The finder runs the edit.
	status, body = call("POST", path, `{"definition":"pick","query":"blue"}`)
	expect(t, status, 200)
	expect(t, body["group"].(map[string]any)["current"], any(ByKind))

	edit.Steps.Search.Handler = "rank.signals"
	status, body = call("PUT", pick, asJSON(t, edit))
	expect(t, status, 422)
	expect(t, body["reason"], any("definition_invalid"))
	status, _ = call("PUT", pick, `{"nope":1}`)
	expect(t, status, 422)

	status, body = call("DELETE", pick, "")
	expect(t, status, 200)
	expect(t, body["edited"], any(false))
	for _, method := range []string{"GET", "DELETE"} {
		status, body = call(method, definitionsPath+"/nope", "")
		expect(t, status, 404)
		expect(t, body["reason"], any("definition_not_found"))
	}
}

// The list and GET agree on a row that does not run: its seed, or no definition when it has none.
func TestARowThatDoesNotRunIsListedAsItIsRead(t *testing.T) {
	s := newShop(t)
	s.exec(`INSERT INTO finder_definitions (id, body, updated_by) VALUES
		('pick', '{"inputs": 1}', '{"kind": "browser"}'), ('task.scan', '{}', '{"kind": "browser"}'),
		('own', '{"inputs": 1}', '{"kind": "browser"}')`)
	store := Store{Pool: s.pool}
	all, err := store.List(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	expect(t, len(all), len(Seeds())+1)
	for _, l := range all {
		one, err := store.get(t.Context(), l.ID)
		if err != nil {
			t.Fatal(err)
		}
		expect(t, asJSON(t, l), asJSON(t, one))
		expect(t, l.Definition == nil, l.ID == "own")
		expect(t, l.Edited, l.ID == "own")
		expect(t, l.StoredInvalid, l.ID == "own" || l.ID == "pick" || l.ID == "task.scan")
	}
	_, err = Runner{Pool: s.pool, Defs: store}.Find(t.Context(), Request{Definition: "own", Query: "blue"})
	expect(t, reason(t, err), "definition_invalid")
}
