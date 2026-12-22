package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/registry"
)

func TestSetArchivedMarksEachSessionAndGoesOnAfterARefusal(t *testing.T) {
	const live, ended = "aaaaaaaa-1111-4111-8111-111111111111", "bbbbbbbb-2222-4222-8222-222222222222"
	machine := strings.Repeat("ab", 32)
	var got []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]bool
		_ = json.NewDecoder(r.Body).Decode(&body)
		b, _ := json.Marshal(body)
		got = append(got, r.Method+" "+r.URL.Path+" "+string(b)+" "+r.Header.Get("Authorization"))
		if strings.Contains(r.URL.Path, live) && body["archived"] {
			w.Header().Set("Content-Type", "application/problem+json")
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"detail":"that session still runs on that machine","reason":"session-live"}`))
			return
		}
		_, _ = w.Write([]byte(`{"archived":true}`))
	}))
	defer srv.Close()
	token := filepath.Join(t.TempDir(), "token")
	if err := os.WriteFile(token, []byte("tok\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	client, err := registry.New(srv.URL+"/api/v1", token)
	if err != nil {
		t.Fatal(err)
	}
	route := func(id, archived string) string {
		return "PUT /api/v1/internal/crud/fleet-rotator/machines/" + machine + "/sessions/" + id +
			`/archived {"archived":` + archived + "} Bearer tok"
	}

	var out, errb bytes.Buffer
	code := setArchived(context.Background(), client, machine, []string{live, ended}, true, &out, &errb)
	if code != 1 || out.String() != "archived "+ended+"\n" ||
		!strings.Contains(errb.String(), live+" is not archived") || !strings.Contains(errb.String(), "session-live") {
		t.Fatalf("archive: exit %d, stdout %q, stderr %q", code, out.String(), errb.String())
	}
	if strings.Join(got, "\n") != route(live, "true")+"\n"+route(ended, "true") {
		t.Fatalf("archive sent:\n%s", strings.Join(got, "\n"))
	}

	got, out, errb = nil, bytes.Buffer{}, bytes.Buffer{}
	code = setArchived(context.Background(), client, machine, []string{live}, false, &out, &errb)
	if code != 0 || out.String() != "unarchived "+live+"\n" || errb.Len() != 0 || strings.Join(got, "") != route(live, "false") {
		t.Fatalf("unarchive: exit %d, stdout %q, stderr %q, sent %v", code, out.String(), errb.String(), got)
	}
}
