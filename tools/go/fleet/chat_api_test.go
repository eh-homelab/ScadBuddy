package main

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleet/sbfleet"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetchat"
)

// The server mounts a person's read of fleet chat (#9465) over core's routes.
func TestChatRoutes(t *testing.T) {
	var mu sync.Mutex
	var asked []string
	core := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		asked = append(asked, r.Method+" "+r.URL.Path+"?"+r.URL.RawQuery)
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		if strings.HasSuffix(r.URL.Path, "/messages") {
			_, _ = io.WriteString(w, `{"messages":[{"seq":3,"from":"0a1b2c3d","channel":"eh-homelab/scadbuddy#12",
				"text":"<script>x</script>","sent_at":"2026-12-01T12:00:00Z"}],"more":false}`)
			return
		}
		_, _ = io.WriteString(w, `{"channels":[{"name":"ops","members":["0a1b2c3d"],"last_seq":3,
			"last_sent_at":"2026-12-01T12:00:00Z"}]}`)
	}))
	defer core.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	token := func() (string, error) { return "tok", nil }
	svc := fleetchat.NewService(nil, idleBus{}, fleetchat.DefaultConfig()).
		WithChatReader(sbfleet.ChatReader(sbfleet.NewRegistry(core.URL, token)))
	srv := httptest.NewServer(newMux(ctx, svc, nil))
	defer srv.Close()

	get := func(path string) (int, string) {
		t.Helper()
		res, err := http.Get(srv.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		body, _ := io.ReadAll(res.Body)
		return res.StatusCode, string(body)
	}
	if code, body := get("/api/channels"); code != 200 || !strings.Contains(body, `"name":"ops"`) {
		t.Fatalf("GET /api/channels: %d %s", code, body)
	}
	seg := fleetchat.ChannelSegment("eh-homelab/scadbuddy#12")
	if code, body := get("/api/messages?channel=eh-homelab%2Fscadbuddy%2312&before=9&limit=20"); code != 200 ||
		!strings.Contains(body, "u003cscript") {
		t.Fatalf("GET messages: %d %s", code, body)
	}
	want := []string{
		"GET /api/v1/internal/crud/fleet/channels?",
		"GET /api/v1/internal/crud/fleet/channels/" + seg + "/messages?before=9&limit=20",
	}
	mu.Lock()
	defer mu.Unlock()
	if strings.Join(asked, "\n") != strings.Join(want, "\n") {
		t.Fatalf("core saw %v, want %v", asked, want)
	}
}

// leakyChannels and leakyMessages answer the chat reads with secret-like fields beside the
// real ones: none of them may reach a response.
const leakyChannels = `{"channels":[{"name":"ops","members":["0a1b2c3d"],"last_seq":3,
	"last_sent_at":"2026-12-01T12:00:00Z","access_token":"sk-ant-oat01-leaked","email":"someone@example.com",
	"owner":{"login":"someone","oauth_token":"eyJhbGciOiJIUzI1NiJ9.e30.sig"}}],"refresh_token":"sk-ant-ort01-leaked"}`

const leakyMessages = `{"messages":[{"seq":3,"from":"0a1b2c3d","channel":"ops","text":"hello",
	"sent_at":"2026-12-01T12:00:00Z","secret":"sk-ant-oat01-leaked","sender_email":"someone@example.com",
	"session":{"credential":{"refresh_token":"sk-ant-ort01-leaked"}}}],"more":false,"bearer":"eyJhbGciOiJIUzI1NiJ9.e30.sig"}`

func TestChatRoutesNoSecrets(t *testing.T) {
	core := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if strings.HasSuffix(r.URL.Path, "/messages") {
			_, _ = io.WriteString(w, leakyMessages)
			return
		}
		_, _ = io.WriteString(w, leakyChannels)
	}))
	defer core.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	token := func() (string, error) { return "tok", nil }
	svc := fleetchat.NewService(nil, idleBus{}, fleetchat.DefaultConfig()).
		WithChatReader(sbfleet.ChatReader(sbfleet.NewRegistry(core.URL, token)))
	srv := httptest.NewServer(newMux(ctx, svc, nil))
	defer srv.Close()

	for _, path := range []string{"/api/channels", "/api/messages?channel=ops"} {
		res, err := http.Get(srv.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(res.Body)
		res.Body.Close()
		if res.StatusCode != 200 {
			t.Fatalf("GET %s: %d %s", path, res.StatusCode, body)
		}
		assertNoSecrets(t, body)
		if strings.Contains(string(body), "leaked") || strings.Contains(string(body), "example.com") {
			t.Errorf("GET %s: a secret reached the response: %s", path, body)
		}
	}
}
