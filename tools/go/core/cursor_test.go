package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/bus"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

// The realtime cursor on core's CRUD answers (#9683): the id of the last bus event the hub
// heard, as api/realtime.py EventCursor stamps Python's.
func TestCrudAnswersCarryTheLastEventTheHubHeard(t *testing.T) {
	pool := testdb.New(t)
	hub := bus.NewHub(pool, nil)
	t.Cleanup(hub.Close)
	next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusTeapot) })
	router, err := newRouter(pool, next, nil, "session-events:read", "", callerPackages, nil, nil, nil,
		withStreams(&streams{hub: hub, env: func(string) string { return "" }}))
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(router)
	t.Cleanup(server.Close)
	a := &api{t: t, pool: pool, url: server.URL}
	a.token = a.credential("agent", "api", "crud.agent")
	hub.Start(5 * time.Second)
	read := base + "/sessions/00000000-0000-4000-8000-000000000000/events/last-seq"

	if got := a.do("GET", read, "").header.Values(crud.CursorHeader); len(got) != 0 {
		t.Fatalf("cursor %q before any event was heard", got)
	}

	bus.Publish(context.Background(), pool, "test.changed", httpx.Field{Key: "topics", Value: []string{"test:1"}})
	var logged string
	if err := pool.QueryRow(context.Background(),
		`SELECT event_id FROM events ORDER BY seq DESC LIMIT 1`).Scan(&logged); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for hub.Live() != logged && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	answer := a.do("GET", read, "")
	if got := answer.header.Get(crud.CursorHeader); got != logged {
		t.Fatalf("cursor %q (status %d), want the logged event %q", got, answer.status, logged)
	}
	if got := a.do("GET", base+"/not-a-route", "").header.Values(crud.CursorHeader); len(got) != 0 {
		t.Errorf("a forwarded answer carries core's cursor %q", got)
	}

	// After the listener comes back, a NOTIFY sent in the gap was never heard here.
	hub.Gap()
	if got := a.do("GET", read, "").header.Values(crud.CursorHeader); len(got) != 0 {
		t.Errorf("cursor %q after a reconnect, before a fresh event", got)
	}
}
