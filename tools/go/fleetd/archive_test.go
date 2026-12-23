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
	"time"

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
	_, code := setArchived(context.Background(), client, machine, []string{live, ended}, true, &out, &errb)
	if code != 1 || out.String() != "archived "+ended+"\n" ||
		!strings.Contains(errb.String(), live+" is not archived") || !strings.Contains(errb.String(), "session-live") {
		t.Fatalf("archive: exit %d, stdout %q, stderr %q", code, out.String(), errb.String())
	}
	if strings.Join(got, "\n") != route(live, "true")+"\n"+route(ended, "true") {
		t.Fatalf("archive sent:\n%s", strings.Join(got, "\n"))
	}

	got, out, errb = nil, bytes.Buffer{}, bytes.Buffer{}
	_, code = setArchived(context.Background(), client, machine, []string{live}, false, &out, &errb)
	if code != 0 || out.String() != "unarchived "+live+"\n" || errb.Len() != 0 || strings.Join(got, "") != route(live, "false") {
		t.Fatalf("unarchive: exit %d, stdout %q, stderr %q, sent %v", code, out.String(), errb.String(), got)
	}
}

// archiveCore answers the settings and, per session, the pushes in turn (the last one again).
func archiveCore(t *testing.T, uploads bool, pushes map[string][]string) (*registry.Client, *int) {
	t.Helper()
	reads := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/settings") {
			_ = json.NewEncoder(w).Encode(map[string]bool{"session_files_upload": uploads})
			return
		}
		reads++
		parts := strings.Split(r.URL.Path, "/")
		id := parts[len(parts)-2]
		answers := pushes[id]
		if len(answers) == 0 {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		_, _ = w.Write([]byte(`{"push":` + answers[0] + `}`))
		if len(answers) > 1 {
			pushes[id] = answers[1:]
		}
	}))
	t.Cleanup(srv.Close)
	token := filepath.Join(t.TempDir(), "token")
	if err := os.WriteFile(token, []byte("tok\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	client, err := registry.New(srv.URL+"/api/v1", token)
	if err != nil {
		t.Fatal(err)
	}
	return client, &reads
}

// Archive waits for the running fleetd's answer, and says which sessions still have files on
// this machine only, or that nothing answered (#11410).
func TestArchiveSaysWhichFilesAreStillHere(t *testing.T) {
	const waiting, sent = `{"files":null,"unsent":null}`, `{"files":3,"unsent":0}`
	for name, c := range map[string]struct {
		uploads  bool
		answers  []string
		wait     time.Duration
		ok       bool
		out, err string
	}{
		"sent after a while": {true, []string{waiting, `{"files":3,"unsent":2}`, sent}, time.Minute, true, "all 3 of its files", ""},
		"no file left":       {true, []string{`{"files":0,"unsent":0}`}, time.Minute, true, "no file of it left", ""},
		"some left":          {true, []string{waiting, `{"files":3,"unsent":2}`}, 30 * time.Millisecond, false, "", "2 of its 3 files are still on this machine only"},
		"no answer":          {true, []string{waiting}, 30 * time.Millisecond, false, "", "has not said that its files are sent"},
		"no wait":            {true, []string{waiting}, 0, false, "", "has not said that its files are sent"},
		"mark cleared":       {true, []string{"null"}, time.Hour, false, "", "has not said that its files are sent"},
		"an older core":      {true, nil, time.Hour, false, "", "did not read"},
		"uploads are off":    {false, []string{waiting}, time.Hour, true, "", "uploads are off"},
	} {
		t.Run(name, func(t *testing.T) {
			const id = "aaaaaaaa-1111-4111-8111-111111111111"
			client, reads := archiveCore(t, c.uploads, map[string][]string{id: c.answers})
			var out, errb bytes.Buffer
			ok := waitForFiles(context.Background(), client, "m", []string{id}, c.wait, time.Millisecond, &out, &errb)
			if ok != c.ok || !strings.Contains(out.String(), c.out) || !strings.Contains(errb.String(), c.err) ||
				(c.err == "") != (errb.Len() == 0) {
				t.Fatalf("ok %v, stdout %q, stderr %q", ok, out.String(), errb.String())
			}
			if c.wait == 0 && *reads != 1 {
				t.Fatalf("%d reads with no wait", *reads)
			}
		})
	}
}
