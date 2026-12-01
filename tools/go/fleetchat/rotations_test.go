package fleetchat

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

type fakeRotations struct {
	list    []RotationInfo
	more    bool
	err     error
	queries []RotationsQuery
}

func (f *fakeRotations) Rotations(_ context.Context, q RotationsQuery) ([]RotationInfo, bool, error) {
	f.queries = append(f.queries, q)
	return f.list, f.more, f.err
}

const rotationID = "7d1e0c2a-0000-4000-8000-000000000001"

func someRotation() RotationInfo {
	at := time.Date(2026, 11, 28, 12, 0, 0, 0, time.UTC)
	return RotationInfo{
		ID:        rotationID,
		Machine:   RotationMachine{ID: strings.Repeat("ab", 32), Hostname: "devbox"},
		ConfigDir: ptr("/home/u/.claude"),
		From:      &CredentialInfo{ID: "c1", Name: ptr("Main"), Kind: "claude_login", Last4: "wxyz"},
		To:        &CredentialInfo{ID: "c2"},
		Reason:    "rate_limit", RotatedAt: at, VerifiedAt: ptr(at.Add(time.Minute)),
		Sessions: []RotationCheck{{SessionID: sidA, Result: "passed", At: ptr(at.Add(30 * time.Second))}},
	}
}

func newRotationsService(r Rotations) *Service {
	return NewService(newFakeStore(), newFakeBus(), DefaultConfig()).WithRotations(r)
}

func TestListRotationsLimit(t *testing.T) {
	rot := &fakeRotations{}
	svc := newRotationsService(rot)
	for _, l := range []int{-1, 0, 1, 200, 201} {
		if _, err := svc.ListRotations(context.Background(), RotationsQuery{Limit: l}); err != nil {
			t.Fatal(err)
		}
	}
	var got []int
	for _, q := range rot.queries {
		got = append(got, q.Limit)
	}
	if want := []int{50, 50, 1, 200, 200}; !equalInts(got, want) {
		t.Errorf("limits %v; want %v", got, want)
	}
	page, err := svc.ListRotations(context.Background(), RotationsQuery{})
	if err != nil || page.Rotations == nil {
		t.Errorf("no rotations: %+v, %v; want an empty list", page, err)
	}
	if _, err := NewService(newFakeStore(), newFakeBus(), DefaultConfig()).ListRotations(context.Background(),
		RotationsQuery{}); !errors.Is(err, ErrNoRotations) {
		t.Errorf("got %v; want ErrNoRotations", err)
	}
}

func equalInts(a, b []int) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func TestRotationsHandler(t *testing.T) {
	rot := &fakeRotations{list: []RotationInfo{someRotation()}, more: true}
	srv := httptest.NewServer(NewRotationsHandler(newRotationsService(rot)))
	defer srv.Close()
	machine := strings.Repeat("ab", 32)
	res, err := http.Get(srv.URL + "?limit=3&after=" + rotationID + "&machine_id=" + machine)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if res.StatusCode != 200 || res.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("GET: %d %v %s", res.StatusCode, res.Header, body)
	}
	if q := rot.queries[0]; q.Limit != 3 || q.After != rotationID || q.MachineID != machine {
		t.Errorf("query %+v", q)
	}
	var page struct {
		Rotations []map[string]any `json:"rotations"`
		More      bool             `json:"more"`
	}
	if err := json.Unmarshal(body, &page); err != nil {
		t.Fatal(err)
	}
	if !page.More || len(page.Rotations) != 1 {
		t.Fatalf("page %s", body)
	}
	r := page.Rotations[0]
	for _, k := range []string{"id", "machine", "config_dir", "from_credential", "to_credential", "reason",
		"rotated_at", "verified_at", "sessions"} {
		if _, ok := r[k]; !ok {
			t.Errorf("no %q in %s", k, body)
		}
	}
	if len(r) != 9 {
		t.Errorf("a rotation holds more than its fields: %s", body)
	}
	checks := r["sessions"].([]any)
	if c := checks[0].(map[string]any); c["session_id"] != sidA || c["result"] != "passed" || len(c) != 3 {
		t.Errorf("check %v", c)
	}

	for name, query := range map[string]string{
		"limit 0":        "?limit=0",
		"limit 201":      "?limit=201",
		"two limits":     "?limit=1&limit=2",
		"bad after":      "?after=nope",
		"bad machine id": "?machine_id=ABC",
		"another query":  "?token=sk-ant-x",
	} {
		if res, err := http.Get(srv.URL + query); err != nil || res.StatusCode != http.StatusBadRequest {
			t.Errorf("%s: %v %v; want 400", name, res, err)
		}
	}
	req, _ := http.NewRequest(http.MethodPost, srv.URL, strings.NewReader(`{}`))
	if res, err := http.DefaultClient.Do(req); err != nil || res.StatusCode != http.StatusMethodNotAllowed {
		t.Errorf("POST: %v %v; want 405", res, err)
	}
	if len(rot.queries) != 1 {
		t.Errorf("a refused request reached the source: %v", rot.queries)
	}

	res, err = http.Head(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	body, _ = io.ReadAll(res.Body)
	res.Body.Close()
	if res.StatusCode != 200 || res.Header.Get("Cache-Control") != "no-store" || len(body) != 0 {
		t.Errorf("HEAD: %d %v %q; want 200, no-store and no body", res.StatusCode, res.Header, body)
	}
}

func TestRotationsHandlerErrors(t *testing.T) {
	for name, c := range map[string]struct {
		svc  *Service
		want int
	}{
		"no source":    {NewService(newFakeStore(), newFakeBus(), DefaultConfig()), http.StatusServiceUnavailable},
		"unknown id":   {newRotationsService(&fakeRotations{err: ErrUnknownRotation}), http.StatusNotFound},
		"core refused": {newRotationsService(&fakeRotations{err: errors.New("core: 500 secret detail")}), http.StatusBadGateway},
	} {
		srv := httptest.NewServer(NewRotationsHandler(c.svc))
		res, err := http.Get(srv.URL)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(res.Body)
		res.Body.Close()
		srv.Close()
		if res.StatusCode != c.want || strings.Contains(string(body), "secret detail") {
			t.Errorf("%s: %d %s; want %d and no detail of the error", name, res.StatusCode, body, c.want)
		}
	}
}
