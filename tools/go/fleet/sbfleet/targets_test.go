package sbfleet

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestTargets(t *testing.T) {
	const worker = "worker-0123456789abcdef"
	var seen []string
	status, answer := 200, `{"target":{"id":"t1"}}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		seen = append(seen, r.Method+" "+r.URL.Path+" "+strings.TrimSpace(string(body)))
		if r.Header.Get("Authorization") != "Bearer made-up" {
			t.Errorf("sent %q", r.Header.Get("Authorization"))
		}
		w.WriteHeader(status)
		_, _ = io.WriteString(w, answer)
	}))
	defer srv.Close()
	token := func() (string, error) { return "made-up", nil }
	c, ctx := NewTargets(srv.URL+"/", token, worker), context.Background()
	at := time.Date(2026, 12, 24, 1, 2, 3, 0, time.FixedZone("", 3600))
	set := Revealed{Credential: &Credential{ID: "c1"}, Epoch: 4}
	const base = "/api/v1/internal/crud/fleet-rotator/targets"
	for want, call := range map[string]func() error{
		"PUT " + base + `/t1/credential {"credential_id":"c1","epoch":4,"secret_updated_at":"2026-12-24T00:02:03Z","worker":"` + worker + `"}`: func() error { _, err := c.Record(ctx, "t1", set, at); return err },
		"POST " + base + `/t1/observed {"secret_updated_at":"2026-12-24T00:02:03Z","worker":"` + worker + `"}`:                                 func() error { _, err := c.Observed(ctx, "t1", &at); return err },
		"POST " + base + `/t1/observed {"secret_updated_at":null,"worker":"` + worker + `"}`:                                                   func() error { _, err := c.Observed(ctx, "t1", nil); return err },
		"POST " + base + `/t1/failed {"error":"no","lost":true,"worker":"` + worker + `"}`:                                                     func() error { _, err := c.Failed(ctx, "t1", "no", true); return err },
		"POST " + base + `/t1/runs {"repo":"widgets","reset_at":"2026-12-24T00:02:03Z","run_attempt":2,"run_id":42,"started_at":"2026-12-24T00:02:03Z","worker":"` + worker + `"}`: func() error {
			_, err := c.Limited(ctx, "t1", Attempt{"widgets", 42, 2}, at, at)
			return err
		},
		"PUT " + base + `/t1/runs {"outcome":"passed","repo":"widgets","run_attempt":2,"run_id":42,"worker":"` + worker + `"}`: func() error { return c.RanAgain(ctx, "t1", Attempt{"widgets", 42, 2}, "passed") },
		"POST " + base + `/t1/reruns {"worker":"` + worker + `"}`:                                                              func() error { _, _, err := c.Reruns(ctx, "t1"); return err },
		"POST " + base + `/claims {"worker":"` + worker + `"}`:                                                                 func() error { _, err := c.Claim(ctx); return err },
		"POST " + base + `/t1/credential {"secret_updated_at":null,"worker":"` + worker + `"}`:                                 func() error { _, err := c.Credential(ctx, "t1", nil); return err },
		"POST /api/v1/internal/crud/fleet/targets/installation " + `{"lost":true,"owner":"acme","repos":null}`: func() error {
			return NewRegistry(srv.URL, token).Installation(ctx, "acme", nil, true)
		},
	} {
		seen = nil
		if err := call(); err != nil {
			t.Errorf("%s: %v", want, err)
		}
		if len(seen) != 1 || seen[0] != want {
			t.Errorf("sent %q, want %q", seen, want)
		}
	}

	answer = `{"credential":null,"epoch":null,"reason":null,"secret":null,"recovers_at":"2026-12-24T05:00:00+00:00"}`
	got, err := c.Credential(ctx, "t1", nil)
	if err != nil || got.Credential != nil || got.RecoversAt == nil || got.RecoversAt.Hour() != 5 {
		t.Errorf("none usable: %+v %v", got, err)
	}
	status = 409
	for reason, want := range map[string]error{"not-wanted": ErrNotWanted, "not-claimed": ErrNotClaimed, "not-the-rotators": ErrNotTheRotators} {
		answer = `{"detail":"no","reason":"` + reason + `"}`
		if _, err := c.Credential(ctx, "t1", nil); !errors.Is(err, want) {
			t.Errorf("%s: %v", reason, err)
		}
	}
}

func TestAnExchangeAsAnotherCaller(t *testing.T) {
	var asked string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked = r.FormValue("client_id")
		_ = json.NewEncoder(w).Encode(map[string]any{"access_token": "sbsvc_0123456789abcdef." + strings.Repeat("a", 43), "expires_in": 900})
	}))
	defer srv.Close()
	proof := filepath.Join(t.TempDir(), "proof")
	if err := os.WriteFile(proof, []byte("made-up-proof"), 0o600); err != nil {
		t.Fatal(err)
	}
	for want, e := range map[string]*Exchange{
		"fleet":       NewExchange(srv.URL, proof, ProofKubernetes),
		RotatorCaller: NewExchange(srv.URL, proof, ProofKubernetes).As(RotatorCaller),
	} {
		if _, err := e.Token(); err != nil || asked != want {
			t.Errorf("asked as %q, want %q: %v", asked, want, err)
		}
	}
}
