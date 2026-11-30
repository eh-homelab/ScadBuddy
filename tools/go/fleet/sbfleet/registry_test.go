package sbfleet

import (
	"context"
	"errors"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// TestChatRegistry: the view keeps the fields fleetchat shows, and a credential that no
// longer exists is named by its id alone.
func TestChatRegistry(t *testing.T) {
	gone := `,{"pid":9,"proc_start":"2","cwd":"/w","config_dir":"/c","credential_id":"c-gone","credential":null,
		"last_seen":"2026-11-26T08:00:00Z","live":true,
		"machine":{"id":"m3","hostname":"h3","last_seen":"2026-11-26T08:00:00Z"}}`
	body := `{"sessions":[` + strings.TrimSuffix(sessionJSON, "]}") + gone + "," + endedHostJSON + `]},` +
		endedSessionJSON + `],"more":true}`
	r, f := newRegistry(t, 200, body)
	list, more, err := ChatRegistry(r).Sessions(context.Background(), 7)
	if err != nil {
		t.Fatal(err)
	}
	// The view asks core for live sessions, so limit counts the sessions with a live host.
	if got := f.last(t); got.Path != base+"/sessions" || got.Query != "limit=7&live=true" {
		t.Fatalf("core saw %+v", got)
	}
	// The ended host and the session with no live host are left out.
	if !more || len(list) != 1 || len(list[0].Hosts) != 3 || *list[0].Handle != "0a1b2c3d" {
		t.Fatalf("read %+v", list)
	}
	for _, h := range list[0].Hosts {
		if h.Machine.ID == "m4" {
			t.Errorf("an ended host is in the view: %+v", h)
		}
	}
	h := list[0].Hosts[0]
	if h.Machine.Hostname != "devbox" || *h.PID != 4242 || *h.Cwd != "/home/u/repo" || *h.GitBranch != "main" ||
		*h.CCVersion != "2.1.332" || h.Credential == nil || h.Credential.Last4 != "wxyz" ||
		h.Credential.Kind != "claude_oauth_token" || h.LastRateLimitAt == nil {
		t.Fatalf("host %+v", h)
	}
	if list[0].Hosts[1].Credential != nil {
		t.Errorf("no credential id: %+v", list[0].Hosts[1].Credential)
	}
	if c := list[0].Hosts[2].Credential; c == nil || c.ID != "c-gone" || c.Last4 != "" || c.Name != nil {
		t.Errorf("a credential that is gone: %+v", c)
	}
}

// TestChatRegistryLastSeenIsALiveHosts: an ended host seen after every live host does not set
// the view's LastSeen; the newest live host's does.
func TestChatRegistryLastSeenIsALiveHosts(t *testing.T) {
	newer := strings.Replace(endedHostJSON, `"last_seen":"2026-11-26T07:00:00Z"`, `"last_seen":"2026-11-26T13:00:00Z"`, 1)
	// The session's own last_seen is the ended host's, as core's raw list sends it.
	session := strings.Replace(sessionJSON, `"handle":"0a1b2c3d","last_seen":"2026-11-26T12:00:00.5Z"`,
		`"handle":"0a1b2c3d","last_seen":"2026-11-26T13:00:00Z"`, 1)
	session = strings.Replace(session, `"hosts":[`, `"hosts":[`+newer+",", 1)
	if session == sessionJSON || !strings.Contains(session, "13:00:00Z") {
		t.Fatal("the fixture did not change")
	}
	r, _ := newRegistry(t, 200, `{"sessions":[`+session+`],"more":false}`)
	list, _, err := ChatRegistry(r).Sessions(context.Background(), 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 1 || len(list[0].Hosts) != 2 {
		t.Fatalf("read %+v", list)
	}
	if want := time.Date(2026, 11, 26, 12, 0, 0, 500_000_000, time.UTC); !list[0].LastSeen.Equal(want) {
		t.Errorf("LastSeen %v, want the newest live host's %v", list[0].LastSeen, want)
	}
}

// TestRegistryLiveSessions: LiveSessions sends core's live filter, with or without a limit.
func TestRegistryLiveSessions(t *testing.T) {
	r, f := newRegistry(t, 200, `{"sessions":[],"more":false}`)
	if _, _, err := r.LiveSessions(context.Background(), 0); err != nil {
		t.Fatal(err)
	}
	if got := f.last(t); got.Path != base+"/sessions" || got.Query != "live=true" {
		t.Fatalf("core saw %+v", got)
	}
	if _, _, err := r.LiveSessions(context.Background(), 3); err != nil {
		t.Fatal(err)
	}
	if got := f.last(t); got.Query != "limit=3&live=true" {
		t.Fatalf("core saw %+v", got)
	}
}

func newRegistry(t *testing.T, status int, body string) (*Registry, *fakeCore) {
	t.Helper()
	f := &fakeCore{status: status, body: body}
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	return NewRegistry(srv.URL+"/", func() (string, error) { return "tok", nil }), f
}

const hostJSON = `{"pid":4242,"proc_start":"97360477",
	"cwd":"/home/u/repo","config_dir":"/home/u/.claude","transcript_path":null,"git_remote":"git@github.com:o/r.git",
	"git_branch":"main","worktree_root":"/home/u/repo","git_head":null,"cc_version":"2.1.332","kind":"interactive",
	"entrypoint":"cli","name":null,"status":"busy","credential_id":"c1",
	"credential":{"id":"c1","name":"Main","kind":"claude_oauth_token","last4":"wxyz"},
	"account_uuid":null,"last_rate_limit_at":"2026-11-26T10:00:00Z","last_reset_at":null,
	"last_seen":"2026-11-26T12:00:00.5Z","previous_session_id":"` + other + `","live":true,
	"continued_in_session_id":null,"archived_at":null,
	"created_at":"2026-11-26T09:00:00Z","updated_at":"2026-11-26T12:00:00Z",
	"machine":{"id":"m1","hostname":"devbox","os":"linux","os_user":"u","service_version":"0.1.0",
		"first_seen":"2026-11-20T00:00:00Z","last_seen":"2026-11-26T12:00:00Z",
		"created_at":"2026-11-20T00:00:00Z","updated_at":"2026-11-26T12:00:00Z"}}`

// sessionJSON is a session on two machines: devbox seen last, then the laptop.
const sessionJSON = `{"session_id":"` + sid + `","handle":"0a1b2c3d","last_seen":"2026-11-26T12:00:00.5Z",
	"hosts":[` + hostJSON + `,{"pid":7,"proc_start":"1","cwd":"/home/u/laptop","config_dir":"/home/u/.claude",
	"transcript_path":null,"git_remote":null,"git_branch":null,"worktree_root":null,"git_head":null,
	"cc_version":null,"kind":null,"entrypoint":null,"name":null,"status":null,"credential_id":null,
	"credential":null,"account_uuid":null,"last_rate_limit_at":null,"last_reset_at":null,
	"last_seen":"2026-11-26T11:00:00Z","previous_session_id":null,"live":true,
	"created_at":"2026-11-26T09:00:00Z","updated_at":"2026-11-26T11:00:00Z",
	"machine":{"id":"m2","hostname":"laptop","os":"linux","os_user":"u","service_version":"0.1.0",
		"first_seen":"2026-11-20T00:00:00Z","last_seen":"2026-11-26T11:00:00Z",
		"created_at":"2026-11-20T00:00:00Z","updated_at":"2026-11-26T11:00:00Z"}}]}`

// endedHostJSON is a host row of a session whose process has ended on that machine: core
// sends null for its pid, proc_start and cwd.
const endedHostJSON = `{"pid":null,"proc_start":null,"cwd":null,"config_dir":"/home/u/.claude",
	"last_seen":"2026-11-26T07:00:00Z","live":false,"continued_in_session_id":"` + other + `",
	"archived_at":"2026-11-26T09:30:00Z","machine":{"id":"m4","hostname":"old","last_seen":"2026-11-26T07:00:00Z"}}`

// endedSessionJSON is a session that has ended on its only machine and that fleet chat
// never saw: core sends null for its handle.
const endedSessionJSON = `{"session_id":"` + other + `","handle":null,"last_seen":"2026-11-26T07:00:00Z",
	"hosts":[` + endedHostJSON + `]}`

// TestRegistryEndedSession: an ended row reads its nulls as nil and Live as false, never as
// pid 0, an empty cwd or an empty handle.
func TestRegistryEndedSession(t *testing.T) {
	r, _ := newRegistry(t, 200, endedSessionJSON)
	s, err := r.Session(context.Background(), other)
	if err != nil {
		t.Fatal(err)
	}
	if s.Handle != nil || len(s.Hosts) != 1 {
		t.Fatalf("read %+v", s)
	}
	h := s.Hosts[0]
	if h.Live || h.PID != nil || h.ProcStart != nil || h.Cwd != nil {
		t.Errorf("ended host %+v; want live false and a nil pid, proc_start and cwd", h)
	}
	if h.ContinuedInSessionID == nil || *h.ContinuedInSessionID != other || h.ArchivedAt == nil ||
		!h.ArchivedAt.Equal(time.Date(2026, 11, 26, 9, 30, 0, 0, time.UTC)) {
		t.Errorf("ended host %+v", h)
	}
}

func TestRegistrySession(t *testing.T) {
	r, f := newRegistry(t, 200, sessionJSON)
	s, err := r.Session(context.Background(), sid)
	if err != nil {
		t.Fatal(err)
	}
	got := f.last(t)
	if got.Method != "GET" || got.Path != base+"/sessions/"+sid || got.Auth != "Bearer tok" {
		t.Fatalf("core saw %+v", got)
	}
	if s.SessionID != sid || s.Handle == nil || *s.Handle != "0a1b2c3d" || len(s.Hosts) != 2 ||
		!s.LastSeen.Equal(time.Date(2026, 11, 26, 12, 0, 0, 500_000_000, time.UTC)) {
		t.Fatalf("read %+v", s)
	}
	h := s.Hosts[0]
	if !h.Live || *h.PID != 4242 || h.Machine.Hostname != "devbox" || h.PreviousSessionID == nil ||
		*h.PreviousSessionID != other || h.ContinuedInSessionID != nil || h.ArchivedAt != nil {
		t.Fatalf("host %+v", h)
	}
	if h.Credential == nil || h.Credential.Last4 != "wxyz" || h.Credential.Name == nil || *h.Credential.Name != "Main" {
		t.Fatalf("credential %+v", h.Credential)
	}
	if h.LastRateLimitAt == nil || !h.LastRateLimitAt.Equal(time.Date(2026, 11, 26, 10, 0, 0, 0, time.UTC)) {
		t.Fatalf("last_rate_limit_at %v", h.LastRateLimitAt)
	}
	if h.LastResetAt != nil || h.TranscriptPath != nil {
		t.Fatalf("a null read as a value: %+v", h)
	}
	laptop := s.Hosts[1]
	if laptop.Machine.ID != "m2" || *laptop.PID != 7 || *laptop.Cwd != "/home/u/laptop" || laptop.Credential != nil {
		t.Fatalf("second host %+v", laptop)
	}
}

func TestRegistrySessions(t *testing.T) {
	r, f := newRegistry(t, 200, `{"sessions":[`+sessionJSON+`],"more":true}`)
	list, more, err := r.Sessions(context.Background(), 2)
	if err != nil {
		t.Fatal(err)
	}
	got := f.last(t)
	// The raw list sends no live filter: it reads every row.
	if got.Path != base+"/sessions" || got.Query != "limit=2" {
		t.Fatalf("core saw %+v", got)
	}
	if len(list) != 1 || !more || list[0].SessionID != sid || len(list[0].Hosts) != 2 {
		t.Fatalf("read %+v, %v", list, more)
	}
}

func TestRegistryErrors(t *testing.T) {
	r, _ := newRegistry(t, 404, problem(404, "unknown-session"))
	if _, err := r.Session(context.Background(), sid); !errors.Is(err, ErrUnknownSession) {
		t.Fatalf("got %v", err)
	}
	r, _ = newRegistry(t, 403, `{"detail":"These routes belong to another service.","reason":"wrong_caller"}`)
	if _, _, err := r.Sessions(context.Background(), 0); err == nil || errors.Is(err, ErrUnknownSession) {
		t.Fatalf("got %v", err)
	}
}

// On the page core's ?live=true sends, every host is live, and the session's last_seen is its
// newest live host's (#8954). The view keeps every host and takes LastSeen from the newest
// one, though it is not the first.
func TestChatRegistryLastSeenOnALivePage(t *testing.T) {
	session := strings.ReplaceAll(sessionJSON, `"last_seen":"2026-11-26T11:00:00Z"`, `"last_seen":"2026-11-26T13:00:00Z"`)
	session = strings.Replace(session, `"handle":"0a1b2c3d","last_seen":"2026-11-26T12:00:00.5Z"`,
		`"handle":"0a1b2c3d","last_seen":"2026-11-26T13:00:00Z"`, 1)
	if session == sessionJSON || strings.Contains(session, `"live":false`) {
		t.Fatal("the fixture is not an all-live page with a newer second host")
	}
	// Core sends the hosts most recently seen first (#8969): the 13:00 laptop, then devbox.
	// The fixture's own order, devbox first, checks that the newest host wins in any order.
	parts := strings.SplitN(session, hostJSON+",", 2)
	if len(parts) != 2 {
		t.Fatal("the fixture does not list devbox's host first")
	}
	laptop := strings.TrimSuffix(parts[1], "]}")
	newestFirst := strings.Replace(session, hostJSON+","+laptop, laptop+","+hostJSON, 1)
	if newestFirst == session {
		t.Fatal("the fixture's hosts were not swapped")
	}
	for name, page := range map[string]string{"core's order": newestFirst, "oldest first": session} {
		r, _ := newRegistry(t, 200, `{"sessions":[`+page+`],"more":false}`)
		list, _, err := ChatRegistry(r).Sessions(context.Background(), 0)
		if err != nil {
			t.Fatal(name, err)
		}
		if len(list) != 1 || len(list[0].Hosts) != 2 {
			t.Fatalf("%s: read %+v", name, list)
		}
		if want := time.Date(2026, 11, 26, 13, 0, 0, 0, time.UTC); !list[0].LastSeen.Equal(want) {
			t.Errorf("%s: LastSeen %v, want the newest live host's %v", name, list[0].LastSeen, want)
		}
	}
}
