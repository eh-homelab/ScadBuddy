package entityhistory

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/store"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

// vectors is backend/tests/fixtures/entity-history-vectors.json, which
// backend/tests/api/test_entity_history_vectors.py writes from the Python routes' answers.
type vectors struct {
	Kinds    []string `json:"kinds"`
	Entities []struct {
		ID, Kind, Ref string
	} `json:"entities"`
	History []struct {
		EventSeq int64   `json:"event_seq"`
		EntityID string  `json:"entity_id"`
		Kind     string  `json:"kind"`
		Ref      string  `json:"ref"`
		Key      string  `json:"key"`
		Op       string  `json:"op"`
		Old      *string `json:"old"`
		New      *string `json:"new"`
		Source   *string `json:"source"`
		At       string  `json:"at"`
		Actor    string  `json:"actor"`
	} `json:"history"`
	SchemaHistory []struct {
		EventSeq int64   `json:"event_seq"`
		Owner    string  `json:"owner"`
		Old      *string `json:"old"`
		New      string  `json:"new"`
		At       string  `json:"at"`
		Actor    string  `json:"actor"`
	} `json:"schema_history"`
	Cases []struct {
		Path   string `json:"path"`
		Status int    `json:"status"`
		Body   string `json:"body"`
	} `json:"cases"`
}

func load(t *testing.T) vectors {
	t.Helper()
	_, file, _, _ := runtime.Caller(0)
	raw, err := os.ReadFile(filepath.Join(filepath.Dir(file), "../../../../../backend/tests/fixtures/entity-history-vectors.json"))
	if err != nil {
		t.Fatal(err)
	}
	var v vectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

// Go's entity kinds are Python's registry KINDS: a kind added to one is added to the other.
func TestTheEntityKindsArePythons(t *testing.T) {
	if got, want := store.EntityKindNames(), load(t).Kinds; !slices.Equal(got, want) {
		t.Errorf("Go's kinds %v, Python's %v", got, want)
	}
}

// Each path answers Python's status and bytes over the rows Python answered from.
func TestTheRoutesAnswerAsPythonDoes(t *testing.T) {
	v := load(t)
	pool := testdb.New(t)
	ctx := t.Context()
	for _, e := range v.Entities {
		if _, err := pool.Exec(ctx, `INSERT INTO entities (id, kind, ref) VALUES ($1, $2, $3)`, e.ID, e.Kind, e.Ref); err != nil {
			t.Fatal(err)
		}
	}
	for _, h := range v.History {
		if _, err := pool.Exec(ctx, `INSERT INTO entity_property_history (event_seq, entity_id, kind, ref, key, op,
			old, new, source, at, actor) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10, $11::jsonb)`,
			h.EventSeq, h.EntityID, h.Kind, h.Ref, h.Key, h.Op, h.Old, h.New, h.Source, h.At, h.Actor); err != nil {
			t.Fatal(err)
		}
	}
	for _, s := range v.SchemaHistory {
		if _, err := pool.Exec(ctx, `INSERT INTO entity_property_schema_history (event_seq, owner, old, new, at, actor)
			VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, $6::jsonb)`, s.EventSeq, s.Owner, s.Old, s.New, s.At, s.Actor); err != nil {
			t.Fatal(err)
		}
	}
	mux := http.NewServeMux()
	for _, p := range PublicAreas(pool, nil)[Area] {
		mux.Handle(p.Pattern, p.Handler)
	}
	if len(v.Cases) == 0 {
		t.Fatal("no cases")
	}
	for _, c := range v.Cases {
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, c.Path, nil))
		if rec.Code != c.Status || rec.Body.String() != c.Body {
			t.Errorf("%s:\n got %d %s\nwant %d %s", c.Path, rec.Code, rec.Body.String(), c.Status, c.Body)
		}
	}
}
