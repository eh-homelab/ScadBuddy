package rotator

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/claudecreds"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/registry"
)

// Every file here is under t.TempDir(): never the real ~/.claude, ~/.claude.json or
// .credentials.json.

const (
	machineID = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	sessionID = "11111111-1111-4111-8111-111111111111"
	base      = "/api/v1/internal/crud/fleet-rotator"
)

// The tokens are fake; the tests check that no log line holds one.
var (
	oldLogin       = `{"accessToken":"old-access-tok","refreshToken":"old-refresh-tok","accountUuid":"acct-a"}`
	oldRefreshed   = `{"accessToken":"old-access-tok2","refreshToken":"old-refresh-tok2","accountUuid":"acct-a"}`
	newLogin       = `{"accessToken":"new-access-tok","refreshToken":"new-refresh-tok","accountUuid":"acct-b","organizationUuid":"org-new"}`
	newRefreshed   = `{"accessToken":"new-access-tok2","refreshToken":"new-refresh-tok2","accountUuid":"acct-b","organizationUuid":"org-new"}`
	thirdLogin     = `{"accessToken":"third-access-tok","refreshToken":"third-refresh-tok","accountUuid":"acct-c"}`
	secretMarkers  = []string{"access-tok", "refresh-tok"}
	clockStart     = time.Date(2026, 10, 24, 22, 0, 0, 0, time.UTC) // the fixture's limit resets 23:30Z
	usageLimitLine = "testdata/rate_limit_usage_limit.jsonl"
)

type answer struct {
	status int
	reason string
}

type call struct {
	key  string // "PUT /leases/old"
	body map[string]any
	raw  string
}

// fakeCore is core's fleet-rotator routes, in memory.
type fakeCore struct {
	// say is a person's say that the rescan poll answers; locked is core's own lock on POST /leases;
	// orphan is another holding that the next chosen lease answers once.
	say    *LoginSay
	locked bool
	orphan string
	t      *testing.T
	mu     sync.Mutex

	calls  []call
	fail   map[string][]answer // queued answers by key; a 0 status is a success
	leases []string            // logins POST /leases hands out, in order: "new", "third"
	// recoversAt, when set, answers POST /leases with no lease.
	recoversAt string
	missing    bool // every route answers 404 with no reason
	events     map[string]bool
	hooks      map[string]func() // run before answering a key
	// shared are the ids POST /leases answers as a shared use, not a lease.
	shared map[string]bool
	// stored overrides a row's stored login (logins) for adoptions and answers.
	stored map[string]string
	// withheld are the ids POST /leases answers with no login (the row is disabled or cooling
	// down), with that recovers_at ("" answers null).
	withheld map[string]string
	// raw, when set, is POST /leases's answer as is.
	raw string
	// noEventDir: POST /events takes no config_dir, as a core before #8611's does, and answers
	// a body with one as core's crud.ParseBody does (422, "Extra inputs are not permitted").
	noEventDir bool
	// refuseEventField: POST /events answers 422 naming the body's field of this name, whatever
	// the body holds.
	refuseEventField string
	// strict: a write-back is checked and stored as core does it. A shared one's previous_sha256
	// must be the stored login's (else 409 older-login), and the login it takes is then the row's
	// stored login.
	strict bool
	// unreachable are the sessions POST /rotations/{id}/continue answers as having no fleet
	// agent; it tells the rest of the last PUT's pending sessions.
	unreachable map[string]bool
	// toldAt are the sessions core has told, with when: a continue skips them, as core does
	// for a session whose at is set.
	toldAt map[string]string
	// named are each rotation's sessions as its last PUT wrote them, kept across reset.
	named map[string][]any
	// captureKept: a capture answers "kept" and stores nothing, as core does when the row of the
	// account holds a newer login than the dir's.
	captureKept bool
	// holdsNothing: POST /leases with holding_only answers 409 holds-nothing, as core does for a
	// dir that holds nothing.
	holdsNothing bool
	// noHoldingOnly: POST /leases takes no holding_only, as a core before #8751's, and answers a
	// body with one as core's crud.ReadBody does (422, "Extra inputs are not permitted").
	noHoldingOnly bool
	// rescanSeq, rescanDone are the machine's rescan as core keeps it (#9297): the last seq a
	// person asked for, and the last one fleetd said it ran.
	rescanSeq, rescanDone int64
	// rescanMore is more members of the rescan read, from their comma on.
	rescanMore string
	// commands is how many tmux commands the rescan read says wait (#9413).
	commands int64
}

func newFake(t *testing.T) *fakeCore {
	return &fakeCore{t: t, fail: map[string][]answer{}, events: map[string]bool{}, hooks: map[string]func(){},
		shared: map[string]bool{}, stored: map[string]string{}, withheld: map[string]string{},
		unreachable: map[string]bool{}, toldAt: map[string]string{}, named: map[string][]any{}}
}

// continueAnswer is core's continue: each pending session of the rotation's last PUT is told,
// or marked unreachable.
func (f *fakeCore) continueAnswer(w io.Writer, rotation string) {
	named := f.named[rotation]
	told, sessions := []any{}, []any{}
	at := "2026-10-24T22:00:00Z"
	for _, s := range named {
		e := map[string]any{}
		for k, v := range s.(map[string]any) {
			e[k] = v
		}
		sessions = append(sessions, e)
		if was, ok := f.toldAt[e["session_id"].(string)]; ok {
			e["at"] = was
		}
		if e["result"] != "pending" || e["at"] != nil {
			continue
		}
		e["at"] = at
		f.toldAt[e["session_id"].(string)] = at
		if f.unreachable[e["session_id"].(string)] {
			e["result"] = "unreachable"
			continue
		}
		told = append(told, map[string]any{"session_id": e["session_id"], "seq": 1})
	}
	_ = json.NewEncoder(w).Encode(map[string]any{"rotation": map[string]any{"sessions": sessions}, "told": told})
}

var logins = map[string]string{"old": oldLogin, "new": newLogin, "third": thirdLogin}
var accounts = map[string]string{"old": "acct-a", "new": "acct-b", "third": "acct-c"}

func (f *fakeCore) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	b, _ := io.ReadAll(r.Body)
	var body map[string]any
	_ = json.Unmarshal(b, &body)
	path := strings.TrimPrefix(r.URL.Path, base)
	key := r.Method + " " + path
	f.mu.Lock()
	f.calls = append(f.calls, call{key, body, string(b)})
	if r.Method == http.MethodPut && strings.HasPrefix(path, "/rotations/") {
		f.named[path], _ = body["sessions"].([]any)
	}
	if r.Header.Get("Authorization") != "Bearer sbpat_test" {
		f.t.Errorf("%s: Authorization %q", key, r.Header.Get("Authorization"))
	}
	hook := f.hooks[key]
	var ans answer
	if q := f.fail[key]; len(q) > 0 {
		ans, f.fail[key] = q[0], q[1:]
	}
	missing := f.missing
	f.mu.Unlock()
	if hook != nil {
		hook()
	}
	w.Header().Set("Content-Type", "application/json")
	if missing {
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(`{"detail":"Not Found"}`))
		return
	}
	if ans.status != 0 {
		w.WriteHeader(ans.status)
		_ = json.NewEncoder(w).Encode(map[string]string{"detail": "fake failure", "reason": ans.reason})
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	switch {
	case key == "POST /leases" && f.noHoldingOnly && body["holding_only"] != nil:
		w.WriteHeader(http.StatusUnprocessableEntity)
		_, _ = w.Write([]byte(`{"type":"about:blank","title":"Unprocessable Content","status":422,` +
			`"detail":"the request did not match the expected shape",` +
			`"errors":[{"loc":["body","holding_only"],"msg":"Extra inputs are not permitted"}]}`))
	case key == "POST /leases" && f.holdsNothing && body["holding_only"] == true:
		w.WriteHeader(http.StatusConflict)
		_ = json.NewEncoder(w).Encode(map[string]string{"detail": "holds nothing", "reason": "holds-nothing"})
	case key == "POST /leases" && body["holds_sha256"] != nil:
		// An adoption: the row whose stored refresh token has that hash, answered with no login,
		// and withheld when the row is in f.withheld.
		for _, id := range []string{"old", "new", "third", "captured"} {
			if refreshSHA([]byte(f.loginOf(id))) == body["holds_sha256"] {
				if at, ok := f.withheld[id]; ok {
					f.withhold(w, id, at)
					return
				}
				f.answer(w, id, "null")
				return
			}
		}
		w.WriteHeader(http.StatusConflict)
		_ = json.NewEncoder(w).Encode(map[string]string{"detail": "not held", "reason": "not-held"})
	case key == "POST /leases" && body["chosen"] != nil:
		// A person's choice: core gives that login, or none that is another.
		id := body["chosen"].(string)
		if f.orphan != "" {
			id, f.orphan = f.orphan, ""
		}
		f.answer(w, id, f.loginOf(id))
	case key == "POST /leases" && f.locked:
		_, _ = fmt.Fprintf(w, `{"mode":null,"lease":null,"shared":null,"recovers_at":%q,"withheld":false,"locked":true}`, f.recoversAt)
	case key == "POST /leases" && f.raw != "":
		_, _ = w.Write([]byte(f.raw))
	case key == "POST /leases":
		if f.recoversAt != "" || len(f.leases) == 0 {
			var at any
			if f.recoversAt != "" {
				at = f.recoversAt
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"lease": nil, "recovers_at": at})
			return
		}
		id := f.leases[0]
		f.leases = f.leases[1:]
		if at, ok := f.withheld[id]; ok {
			f.withhold(w, id, at)
			return
		}
		f.answer(w, id, f.loginOf(id))
	case key == "POST /events" && f.refuseEventField != "":
		w.WriteHeader(http.StatusUnprocessableEntity)
		_, _ = w.Write([]byte(`{"type":"about:blank","title":"Unprocessable Content","status":422,` +
			`"detail":"the request did not match the expected shape",` +
			`"errors":[{"loc":["body","` + f.refuseEventField + `"],"msg":"Input should be a valid string"}]}`))
	case key == "POST /events" && f.noEventDir && body["config_dir"] != nil:
		w.WriteHeader(http.StatusUnprocessableEntity)
		_, _ = w.Write([]byte(`{"type":"about:blank","title":"Unprocessable Content","status":422,` +
			`"detail":"the request did not match the expected shape",` +
			`"errors":[{"loc":["body","config_dir"],"msg":"Extra inputs are not permitted"}]}`))
	case key == "POST /events":
		id, _ := body["entry_uuid"].(string)
		dup := f.events[id]
		f.events[id] = true
		_ = json.NewEncoder(w).Encode(map[string]any{"duplicate": dup, "transition": nil, "cooled": []string{}})
	case f.strict && r.Method == http.MethodPut && strings.HasPrefix(path, "/leases/"):
		id := strings.TrimPrefix(path, "/leases/")
		if body["config_dir"] != nil && body["previous_sha256"] != refreshSHA([]byte(f.loginOf(id))) {
			w.WriteHeader(http.StatusConflict)
			_ = json.NewEncoder(w).Encode(map[string]string{"detail": "older login", "reason": "older-login"})
			return
		}
		var raw map[string]json.RawMessage
		_ = json.Unmarshal(b, &raw)
		f.stored[id] = string(raw["login"])
		_, _ = fmt.Fprintf(w, `{"credential":{"id":%q,"epoch":3}}`, id)
	case r.Method == http.MethodPost && strings.HasSuffix(path, "/continue"):
		f.continueAnswer(w, strings.TrimSuffix(path, "/continue"))
	case key == "POST /machines/"+machineID+"/logins":
		// A capture (#9063): the login is stored as the row "captured", which an adoption by
		// its hash then finds.
		if f.captureKept {
			_, _ = w.Write([]byte(`{"credential":{"id":"captured","epoch":0},"outcome":"kept"}`))
			return
		}
		var raw map[string]json.RawMessage
		_ = json.Unmarshal(b, &raw)
		f.stored["captured"] = string(raw["login"])
		_, _ = w.Write([]byte(`{"credential":{"id":"captured","epoch":0},"outcome":"created"}`))
	case key == "GET /machines/"+machineID+"/rescan":
		say, _ := json.Marshal(f.say)
		_, _ = fmt.Fprintf(w, `{"seq":%d,"done_seq":%d,"pending":%t,"commands":%d,"login":%s%s}`, f.rescanSeq, f.rescanDone,
			f.rescanSeq > f.rescanDone, f.commands, say, f.rescanMore)
	case key == "POST /machines/"+machineID+"/login-choice":
		if f.say != nil && int64(body["seq"].(float64)) == f.say.Seq {
			f.say = &LoginSay{Locked: f.say.Locked, LockTo: f.say.LockTo, Seq: f.say.Seq}
		}
		_, _ = w.Write([]byte(`{}`))
	case key == "POST /machines/"+machineID+"/rescan":
		if seq := int64(body["seq"].(float64)); seq > f.rescanDone && seq <= f.rescanSeq {
			f.rescanDone = seq
		}
		_, _ = fmt.Fprintf(w, `{"seq":%d,"done_seq":%d,"pending":%t}`, f.rescanSeq, f.rescanDone, f.rescanSeq > f.rescanDone)
	case key == "POST /rotations":
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"id":"00000000-0000-4000-8000-0000000000aa"}`))
	default:
		_, _ = w.Write([]byte(`{"credential":{"id":"x","epoch":4}}`))
	}
}

func (f *fakeCore) loginOf(id string) string {
	if l, ok := f.stored[id]; ok {
		return l
	}
	return logins[id]
}

// answer writes POST /leases's answer for id: a lease, or a shared use when f.shared says so.
func (f *fakeCore) answer(w io.Writer, id, login string) {
	// The row's organization is its stored login's, as core records it.
	var stored loginAccount
	_ = json.Unmarshal([]byte(f.loginOf(id)), &stored)
	org := "null"
	if stored.OrganizationUUID != "" {
		org = fmt.Sprintf("%q", stored.OrganizationUUID)
	}
	cred := fmt.Sprintf(`{"id":%q,"epoch":3,"account_uuid":%q,"organization_uuid":%s,"email":"%s@example.com"}`,
		id, accounts[id], org, id)
	if f.shared[id] {
		_, _ = fmt.Fprintf(w, `{"mode":"shared","lease":null,"shared":{"credential":%s,"epoch":3,"login":%s},"recovers_at":null}`,
			cred, login)
		return
	}
	_, _ = fmt.Fprintf(w, `{"mode":"lease","lease":{"credential":%s,"lease_epoch":7,"login":%s},"shared":null,"recovers_at":null}`,
		cred, login)
}

// withhold writes POST /leases's answer for a held row that is not usable now: its credential
// and epoch, no login, and recovers_at (null when at is "").
func (f *fakeCore) withhold(w io.Writer, id, at string) {
	rec := "null"
	if at != "" {
		rec = fmt.Sprintf("%q", at)
	}
	cred := fmt.Sprintf(`{"id":%q,"epoch":3,"account_uuid":%q}`, id, accounts[id])
	if f.shared[id] {
		_, _ = fmt.Fprintf(w, `{"mode":"shared","lease":null,"shared":{"credential":%s,"epoch":3,"login":null},"recovers_at":%s,"withheld":true}`, cred, rec)
		return
	}
	_, _ = fmt.Fprintf(w, `{"mode":"lease","lease":{"credential":%s,"lease_epoch":7,"login":null},"shared":null,"recovers_at":%s,"withheld":true}`, cred, rec)
}

func (f *fakeCore) keys() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []string
	for _, c := range f.calls {
		out = append(out, c.key)
	}
	return out
}

func (f *fakeCore) reset() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = nil
}

func (f *fakeCore) bodies(key string) []call {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []call
	for _, c := range f.calls {
		if c.key == key {
			out = append(out, c)
		}
	}
	return out
}

func (f *fakeCore) queue(key string, a ...answer) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.fail[key] = append(f.fail[key], a...)
}

type clock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *clock) now() time.Time { c.mu.Lock(); defer c.mu.Unlock(); return c.t }
func (c *clock) add(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.t = c.t.Add(d)
}

// env is one test's fake machine: a config dir, a state dir, a transcript and core.
type env struct {
	t          *testing.T
	core       *fakeCore
	clock      *clock
	cfg, state string
	transcript string
	opts       Options
	logs       *syncBuffer
}

type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}
func (s *syncBuffer) String() string { s.mu.Lock(); defer s.mu.Unlock(); return s.b.String() }

func writeFile(t *testing.T, path, data string, mode os.FileMode) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(data), mode); err != nil {
		t.Fatal(err)
	}
}

// newEnv makes the machine. With leased, fleetd's state holds the lease "old", whose login
// is in the config dir.
func newEnv(t *testing.T, leased bool) *env {
	root := t.TempDir()
	e := &env{t: t, core: newFake(t), clock: &clock{t: clockStart}, cfg: filepath.Join(root, "claude"),
		state: filepath.Join(root, "state"), logs: &syncBuffer{}}
	writeFile(t, filepath.Join(e.cfg, ".credentials.json"), `{"claudeAiOauth":`+oldLogin+`,"mcpOAuth":{"x":1}}`, 0o600)
	writeFile(t, filepath.Join(e.cfg, ".claude.json"), `{"numStartups":3,"oauthAccount":{"accountUuid":"acct-a"},"knownAccounts":{"acct-a":{"organizations":{"org-old":"Old"}}}}`, 0o600)
	e.transcript = filepath.Join(e.cfg, "projects", "-home-user-repo", sessionID+".jsonl")
	writeFile(t, e.transcript, line(t, "testdata/assistant.jsonl", "00000000-0000-4000-8000-000000000099", clockStart.Add(-time.Hour)), 0o600)
	if leased {
		st := dirState{ConfigDir: e.cfg, Lease: &heldLease{Held: Held{CredentialID: "old", LeaseEpoch: 1}, Epoch: 2,
			Since: clockStart.Add(-time.Hour), AccountUUID: "acct-a"}}
		if err := writeJSON(statePath(e.state, e.cfg), st); err != nil {
			t.Fatal(err)
		}
	}
	srv := httptest.NewServer(e.core)
	t.Cleanup(srv.Close)
	token := filepath.Join(root, "token")
	writeFile(t, token, "sbpat_test\n", 0o600)
	client, err := registry.New(srv.URL+"/api/v1", token)
	if err != nil {
		t.Fatal(err)
	}
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(e.logs, nil)))
	t.Cleanup(func() {
		slog.SetDefault(prev)
		for _, m := range secretMarkers {
			if strings.Contains(e.logs.String(), m) {
				t.Errorf("a log line holds a token:\n%s", e.logs.String())
			}
		}
	})
	e.opts = Options{Core: &HTTPCore{Client: client, MachineID: machineID}, ConfigDirs: []string{e.cfg},
		StateDir: e.state, Home: root, Now: e.clock.now}
	return e
}

func (e *env) rotator() *Rotator {
	e.t.Helper()
	r, err := New(e.opts)
	if err != nil {
		e.t.Fatal(err)
	}
	e.t.Cleanup(r.Close)
	return r
}

func (e *env) rows() []discover.Row {
	return []discover.Row{{SessionID: sessionID, ConfigDir: e.cfg, TranscriptPath: e.transcript}}
}

// line is a fixture's real (redacted) transcript line with its uuid and timestamp set.
func line(t *testing.T, fixture, uuid string, at time.Time) string {
	t.Helper()
	b, err := os.ReadFile(fixture)
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(bytes.TrimSpace(b), &m); err != nil {
		t.Fatal(err)
	}
	m["uuid"], m["timestamp"] = uuid, at.UTC().Format(time.RFC3339Nano)
	out, _ := json.Marshal(m)
	return string(out) + "\n"
}

func (e *env) appendLine(fixture, uuid string, at time.Time) {
	e.t.Helper()
	f, err := os.OpenFile(e.transcript, os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		e.t.Fatal(err)
	}
	defer f.Close()
	if _, err := f.WriteString(line(e.t, fixture, uuid, at)); err != nil {
		e.t.Fatal(err)
	}
}

func (e *env) login() string {
	e.t.Helper()
	b, err := claudecreds.ReadLogin(e.cfg)
	if err != nil {
		e.t.Fatal(err)
	}
	return string(b)
}

func (e *env) setLogin(login string) {
	e.t.Helper()
	writeFile(e.t, filepath.Join(e.cfg, ".credentials.json"), `{"claudeAiOauth":`+login+`,"mcpOAuth":{"x":1}}`, 0o600)
}

func (e *env) state0() dirState {
	e.t.Helper()
	var st dirState
	if err := readJSON(statePath(e.state, e.cfg), &st); err != nil {
		e.t.Fatal(err)
	}
	return st
}

func (e *env) pending() []Held {
	e.t.Helper()
	var p []Held
	if err := readJSON(pendingPath(e.state, e.cfg), &p); err != nil {
		e.t.Fatal(err)
	}
	return p
}

func exists(p string) bool { _, err := os.Stat(p); return err == nil }

func equalKeys(t *testing.T, got, want []string) {
	t.Helper()
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("calls:\n  %s\nwant:\n  %s", strings.Join(got, "\n  "), strings.Join(want, "\n  "))
	}
}

const (
	limitUUID  = "00000000-0000-4000-8000-000000000001"
	limitUUID2 = "00000000-0000-4000-8000-000000000011"
)

// start runs the first Step: the lease is checked and the login written back once.
func (e *env) start(r *Rotator) {
	e.t.Helper()
	r.Step(context.Background(), e.rows())
	e.core.reset()
}

func TestRateLimitRotatesInSpecOrder(t *testing.T) {
	e := newEnv(t, true)
	e.core.leases = []string{"new"}
	r := e.rotator()
	r.Step(context.Background(), e.rows())
	equalKeys(t, e.core.keys(), []string{"POST /leases/old/renew", "PUT /leases/old"})
	e.core.reset()

	locks := []string{".oauth_refresh.lock", ".storage-write.lock"}
	e.core.hooks["PUT /leases/old"] = func() {
		// Step 3: inside Claude Code's locks, and before the file changes.
		for _, l := range locks {
			if !exists(filepath.Join(e.cfg, l)) {
				t.Errorf("write-back without the lock %s", l)
			}
		}
		if got := e.login(); got != oldLogin {
			t.Errorf("the file changed before the write-back: %s", got)
		}
	}
	e.core.hooks["DELETE /leases/old"] = func() {
		// Step 5: the file holds the new login and the locks are released.
		for _, l := range locks {
			if exists(filepath.Join(e.cfg, l)) {
				t.Errorf("the old lease was released while %s was held", l)
			}
		}
		if got := e.login(); got != newLogin {
			t.Errorf("the old lease was released before the new login went in: %s", got)
		}
	}
	e.appendLine(usageLimitLine, limitUUID, clockStart.Add(-time.Minute))
	r.Step(context.Background(), e.rows())
	equalKeys(t, e.core.keys(), []string{"POST /events", "POST /leases", "PUT /leases/old", "DELETE /leases/old", "POST /rotations"})

	ev := e.core.bodies("POST /events")[0].body
	want := map[string]any{"machine_id": machineID, "entry_uuid": limitUUID, "session_id": sessionID,
		"credential_id": "old", "epoch": float64(4), "kind": "rate_limit", "until": "2026-10-24T23:30:00Z",
		"reset_source": "epoch"}
	for k, v := range want {
		if ev[k] != v {
			t.Errorf("event %s = %v, want %v", k, ev[k], v)
		}
	}
	if !strings.HasPrefix(ev["reason"].(string), "rate_limit (usage_limit_reached): You've hit your session limit") {
		t.Errorf("event reason %q", ev["reason"])
	}
	lease := e.core.bodies("POST /leases")[0].body
	if lease["config_dir"] != e.cfg || fmt.Sprint(lease["replacing"]) != "map[credential_id:old lease_epoch:1]" {
		t.Errorf("lease body %v", lease)
	}
	if got := e.core.bodies("PUT /leases/old")[0].body; fmt.Sprint(got["login"]) != fmt.Sprint(jsonOf(t, oldLogin)) || got["lease_epoch"] != float64(1) {
		t.Errorf("write-back body %v", got)
	}
	del := e.core.bodies("DELETE /leases/old")
	if len(del) != 1 {
		t.Fatalf("releases %v", del)
	}
	rot := e.core.bodies("POST /rotations")[0].body
	if rot["from_credential_id"] != "old" || rot["to_credential_id"] != "new" || rot["config_dir"] != e.cfg {
		t.Errorf("rotation body %v", rot)
	}

	// The file: only claudeAiOauth changed, mode 0600.
	b, _ := os.ReadFile(filepath.Join(e.cfg, ".credentials.json"))
	if !strings.Contains(string(b), `"mcpOAuth":{"x":1}`) {
		t.Errorf(".credentials.json lost a key: %s", b)
	}
	if fi, _ := os.Stat(filepath.Join(e.cfg, ".credentials.json")); fi.Mode().Perm() != 0o600 {
		t.Errorf(".credentials.json mode %v", fi.Mode().Perm())
	}
	cj, _ := os.ReadFile(filepath.Join(e.cfg, ".claude.json"))
	var home map[string]any
	_ = json.Unmarshal(cj, &home)
	if fmt.Sprint(home["oauthAccount"]) != "map[accountUuid:acct-b emailAddress:new@example.com organizationUuid:org-new]" || home["numStartups"] != float64(3) {
		t.Errorf(".claude.json %s", cj)
	}
	if moves, _ := home["approvedAccountMoves"].(map[string]any); len(moves) != 1 || moves["login:acct-a:org-old>login:acct-b:org-new"] != true {
		t.Errorf(".claude.json approvedAccountMoves: %s", cj)
	}
	st := e.state0()
	if st.Lease == nil || st.Lease.CredentialID != "new" || st.Lease.LeaseEpoch != 7 || st.Next != nil {
		t.Errorf("state %+v", st)
	}
	if fi, _ := os.Stat(statePath(e.state, e.cfg)); fi.Mode().Perm() != 0o600 {
		t.Errorf("state mode %v", fi.Mode().Perm())
	}
}

func jsonOf(t *testing.T, s string) any {
	var v any
	if err := json.Unmarshal([]byte(s), &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func TestWriteBackFailureKeepsFileAndOldLease(t *testing.T) {
	e := newEnv(t, true)
	e.core.leases = []string{"new"}
	r := e.rotator()
	e.start(r)
	e.core.queue("PUT /leases/old", answer{status: 503})
	e.appendLine(usageLimitLine, limitUUID, clockStart.Add(-time.Minute))
	r.Step(context.Background(), e.rows())
	equalKeys(t, e.core.keys(), []string{"POST /events", "POST /leases", "PUT /leases/old", "DELETE /leases/new"})
	if got := e.login(); got != oldLogin {
		t.Errorf("the file changed: %s", got)
	}
	if st := e.state0(); st.Lease == nil || st.Lease.CredentialID != "old" || st.Next != nil {
		t.Errorf("state %+v", st)
	}
	if p := e.pending(); len(p) != 0 {
		t.Errorf("pending %v", p)
	}
	if exists(filepath.Join(e.cfg, ".storage-write.lock")) {
		t.Error("a lock was left")
	}
}

func TestPendingReleaseIsRetried(t *testing.T) {
	e := newEnv(t, true)
	e.core.leases = []string{"new", "third"}
	r := e.rotator()
	e.start(r)
	e.core.queue("PUT /leases/old", answer{status: 503})
	e.core.queue("DELETE /leases/new", answer{status: 503})
	e.appendLine(usageLimitLine, limitUUID, clockStart.Add(-time.Minute))
	r.Step(context.Background(), e.rows())
	if p := e.pending(); len(p) != 1 || p[0] != (Held{CredentialID: "new", LeaseEpoch: 7}) {
		t.Fatalf("pending %v", p)
	}
	if fi, _ := os.Stat(pendingPath(e.state, e.cfg)); fi.Mode().Perm() != 0o600 {
		t.Errorf("pending mode %v", fi.Mode().Perm())
	}

	// At start, a new process releases it before anything else.
	e.core.reset()
	e.core.queue("DELETE /leases/new", answer{status: 503})
	r2 := e.rotator()
	r2.Step(context.Background(), e.rows())
	if k := e.core.keys(); len(k) == 0 || k[0] != "DELETE /leases/new" {
		t.Fatalf("start calls %v", k)
	}
	if len(e.pending()) != 1 {
		t.Fatal("a failed release left the pending file")
	}
	// The next scan releases it, then a rotation may ask again (a minute after the last).
	e.core.reset()
	e.clock.add(RotateEvery)
	r2.Step(context.Background(), e.rows())
	if k := e.core.keys(); len(k) == 0 || k[0] != "DELETE /leases/new" {
		t.Fatalf("scan calls %v", k)
	}
	if exists(pendingPath(e.state, e.cfg)) {
		t.Error("the pending file is still there")
	}
	// r2 never saw the rate limit (its tail started at the end), so it does not rotate.
	if got := e.login(); got != oldLogin {
		t.Errorf("the file changed: %s", got)
	}
	// The original process, which saw the limit, releases what it still has pending before
	// it asks for another lease, then rotates.
	e.core.reset()
	r.Step(context.Background(), e.rows())
	k := e.core.keys()
	if len(k) == 0 || k[0] != "DELETE /leases/new" || !contains(k, "POST /leases") || e.login() != thirdLogin {
		t.Fatalf("calls %v, login %s", k, e.login())
	}
}

func contains(s []string, v string) bool {
	for _, x := range s {
		if x == v {
			return true
		}
	}
	return false
}

func TestRefreshRacingRotationIsWrittenBack(t *testing.T) {
	e := newEnv(t, true)
	e.core.leases = []string{"new"}
	r := e.rotator()
	e.start(r)
	// Claude Code is refreshing the old login: it holds .oauth_refresh.lock and writes the
	// refreshed tokens just before it lets go. The rotation waits for it, then writes the
	// refreshed login back, not the one fleetd saw last.
	lock := filepath.Join(e.cfg, ".oauth_refresh.lock")
	if err := os.Mkdir(lock, 0o700); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		time.Sleep(300 * time.Millisecond)
		e.setLogin(oldRefreshed)
		_ = os.Remove(lock)
	}()
	e.appendLine(usageLimitLine, limitUUID, clockStart.Add(-time.Minute))
	r.Step(context.Background(), e.rows())
	<-done
	wb := e.core.bodies("PUT /leases/old")
	if len(wb) != 1 || fmt.Sprint(wb[0].body["login"]) != fmt.Sprint(jsonOf(t, oldRefreshed)) {
		t.Fatalf("write-backs %v", wb)
	}
	if got := e.login(); got != newLogin {
		t.Fatalf("file %s", got)
	}
	// A refresh of the new login after the rotation is written back to the new row.
	e.core.reset()
	time.Sleep(10 * time.Millisecond)
	e.setLogin(newRefreshed)
	r.Step(context.Background(), e.rows())
	wb = e.core.bodies("PUT /leases/new")
	if len(wb) != 1 || fmt.Sprint(wb[0].body["login"]) != fmt.Sprint(jsonOf(t, newRefreshed)) || wb[0].body["lease_epoch"] != float64(7) {
		t.Fatalf("write-backs after the rotation %v (calls %v)", wb, e.core.keys())
	}
	// No change, no write-back.
	e.core.reset()
	r.Step(context.Background(), e.rows())
	if contains(e.core.keys(), "PUT /leases/new") {
		t.Error("wrote back with no change")
	}
}

func TestAtMostOneRotationAMinute(t *testing.T) {
	e := newEnv(t, true)
	e.core.leases = []string{"new", "third"}
	r := e.rotator()
	e.start(r)
	e.appendLine(usageLimitLine, limitUUID, clockStart.Add(-time.Minute))
	r.Step(context.Background(), e.rows())
	if e.login() != newLogin {
		t.Fatal("no first rotation")
	}
	// The new login is limited too, 15 s after it went in.
	e.clock.add(20 * time.Second)
	e.core.reset()
	e.appendLine(usageLimitLine, limitUUID2, e.clock.now().Add(-5*time.Second))
	r.Step(context.Background(), e.rows())
	if contains(e.core.keys(), "POST /leases") {
		t.Fatalf("rotated twice in a minute: %v", e.core.keys())
	}
	if ev := e.core.bodies("POST /events"); len(ev) != 1 || ev[0].body["credential_id"] != "new" {
		t.Fatalf("events %v", ev)
	}
	e.clock.add(41 * time.Second)
	e.core.reset()
	r.Step(context.Background(), e.rows())
	if !contains(e.core.keys(), "POST /leases") || e.login() != thirdLogin {
		t.Fatalf("no second rotation after a minute: %v", e.core.keys())
	}
}

func TestNoUsableLoginWaitsForRecoversAt(t *testing.T) {
	e := newEnv(t, true)
	e.core.recoversAt = clockStart.Add(30 * time.Minute).Format("2006-01-02T15:04:05.999999")
	r := e.rotator()
	e.start(r)
	e.appendLine(usageLimitLine, limitUUID, clockStart.Add(-time.Minute))
	r.Step(context.Background(), e.rows())
	if n := len(e.core.bodies("POST /leases")); n != 1 {
		t.Fatalf("leases asked %d", n)
	}
	for i := 0; i < 5; i++ {
		e.clock.add(5 * time.Minute)
		r.Step(context.Background(), e.rows())
	}
	if n := len(e.core.bodies("POST /leases")); n != 1 {
		t.Fatalf("asked again before recovers_at: %d", n)
	}
	e.core.mu.Lock()
	e.core.recoversAt, e.core.leases = "", []string{"new"}
	e.core.mu.Unlock()
	e.clock.add(5 * time.Minute)
	r.Step(context.Background(), e.rows())
	if n := len(e.core.bodies("POST /leases")); n != 2 || e.login() != newLogin {
		t.Fatalf("no rotation at recovers_at: %d %v", n, e.core.keys())
	}
}

func TestMissingRoutesLoggedOnceAndRetried(t *testing.T) {
	e := newEnv(t, true)
	e.core.missing = true
	r := e.rotator()
	r.Step(context.Background(), e.rows())
	e.appendLine("testdata/billing_error.jsonl", limitUUID, clockStart.Add(-time.Minute))
	for i := 0; i < 4; i++ {
		e.clock.add(time.Minute)
		r.Step(context.Background(), e.rows())
	}
	if n := strings.Count(e.logs.String(), "rotator routes not on this server yet"); n != 1 {
		t.Fatalf("logged %d times:\n%s", n, e.logs.String())
	}
	// Once core has the routes, the lease is checked and the event goes out.
	e.core.mu.Lock()
	e.core.missing = false
	e.core.mu.Unlock()
	e.clock.add(10 * time.Minute)
	e.core.reset()
	r.Step(context.Background(), e.rows())
	if ev := e.core.bodies("POST /events"); len(ev) != 1 || ev[0].body["kind"] != "permanent" {
		t.Fatalf("events %v (calls %v)", ev, e.core.keys())
	}
}

func TestEventsAreSentAgainAndDeduplicated(t *testing.T) {
	e := newEnv(t, true)
	r := e.rotator()
	e.start(r)
	e.core.queue("POST /events", answer{status: 503}, answer{status: 0})
	e.appendLine("testdata/billing_error.jsonl", limitUUID, clockStart.Add(-time.Minute))
	r.Step(context.Background(), e.rows())
	e.clock.add(retryMin)
	r.Step(context.Background(), e.rows())
	ev := e.core.bodies("POST /events")
	if len(ev) != 2 || ev[0].raw != ev[1].raw {
		t.Fatalf("events %v", ev)
	}
	// The same entry again (a resend after a lost answer) is core's duplicate: nothing breaks.
	e.appendLine("testdata/billing_error.jsonl", limitUUID, clockStart.Add(-time.Minute))
	r.Step(context.Background(), e.rows())
	if ev = e.core.bodies("POST /events"); len(ev) != 3 || len(e.core.events) != 1 {
		t.Fatalf("events %d, stored %d", len(ev), len(e.core.events))
	}
	if !strings.Contains(ev[0].body["reason"].(string), "billing_error: Credit balance is too low") {
		t.Errorf("reason %q", ev[0].body["reason"])
	}
	if contains(e.core.keys(), "POST /leases") {
		t.Error("a permanent failure rotated")
	}
	// A refusal (422) is not sent again.
	e.core.reset()
	e.core.queue("POST /events", answer{status: 422, reason: "credential-refused"})
	e.appendLine("testdata/billing_error.jsonl", limitUUID2, clockStart.Add(-time.Minute))
	r.Step(context.Background(), e.rows())
	e.clock.add(time.Hour)
	r.Step(context.Background(), e.rows())
	if n := len(e.core.bodies("POST /events")); n != 1 {
		t.Fatalf("a refused event was sent %d times", n)
	}
}

func TestTransientEventsAreDropped(t *testing.T) {
	e := newEnv(t, true)
	r := e.rotator()
	e.start(r)
	e.appendLine("testdata/server_error.jsonl", limitUUID, clockStart.Add(-time.Minute))
	e.appendLine("testdata/assistant.jsonl", limitUUID2, clockStart.Add(-time.Minute))
	r.Step(context.Background(), e.rows())
	if k := e.core.keys(); len(k) != 0 {
		t.Fatalf("calls %v", k)
	}
}

func TestPlainRateLimitUsesTheDefaultCooldown(t *testing.T) {
	e := newEnv(t, true)
	r := e.rotator()
	e.start(r)
	e.appendLine("testdata/rate_limit_plain_429.jsonl", limitUUID, clockStart.Add(-time.Minute))
	r.Step(context.Background(), e.rows())
	ev := e.core.bodies("POST /events")
	if len(ev) != 1 || ev[0].body["reset_source"] != "default" || ev[0].body["until"] != clockStart.Add(DefaultCooldown).Format(time.RFC3339) {
		t.Fatalf("events %v", ev)
	}
}

// A lease that ended is followed by an adoption of the dir's login: the file is kept.
func TestLeaseStaleAtStartAdoptsTheDirsLoginAgain(t *testing.T) {
	e := newEnv(t, true)
	e.core.leases = []string{"new"}
	e.core.queue("POST /leases/old/renew", answer{status: 409, reason: "lease-stale"})
	r := e.rotator()
	r.Step(context.Background(), e.rows())
	// The adopted lease's login is written back at the next step.
	r.Step(context.Background(), e.rows())
	equalKeys(t, e.core.keys(), []string{"POST /leases/old/renew", "POST /leases", "PUT /leases/old"})
	if b := e.core.bodies("POST /leases")[0].body; b["replacing"] != nil || b["holds_sha256"] != refreshSHA([]byte(oldLogin)) {
		t.Errorf("lease body %v", b)
	}
	if e.login() != oldLogin {
		t.Fatalf("file %s", e.login())
	}
	if st := e.state0(); st.Lease == nil || st.Lease.CredentialID != "old" {
		t.Errorf("state %+v", st)
	}
}

func TestLeaseStaleWithAnotherAccountLeavesTheLogin(t *testing.T) {
	e := newEnv(t, true)
	e.setLogin(`{"accessToken":"person-access-tok","refreshToken":"person-refresh-tok","accountUuid":"acct-z"}`)
	e.core.queue("POST /leases/old/renew", answer{status: 409, reason: "lease-stale"})
	r := e.rotator()
	r.Step(context.Background(), e.rows())
	// The person's login is not in the pool: core says not-held, and fleetd leaves it.
	equalKeys(t, e.core.keys(), []string{"POST /leases/old/renew", "POST /leases"})
	if !strings.Contains(e.login(), "acct-z") {
		t.Fatal("a person's login was overwritten")
	}
}

// A dir whose login is not in the pool is left alone: one adoption is refused (not-held),
// logged once, and asked again only after NoRecoveryWait.
func TestDirWithALoginNotInThePoolIsLeftAlone(t *testing.T) {
	e := newEnv(t, false)
	person := `{"accessToken":"person-access-tok","refreshToken":"person-refresh-tok","accountUuid":"acct-z"}`
	e.setLogin(person)
	e.core.leases = []string{"new"}
	r := e.rotator()
	r.Step(context.Background(), e.rows())
	e.appendLine(usageLimitLine, limitUUID, clockStart.Add(-time.Minute))
	e.clock.add(time.Minute)
	r.Step(context.Background(), e.rows())
	equalKeys(t, e.core.keys(), []string{"POST /leases"})
	if e.login() != person {
		t.Fatal("the login was overwritten")
	}
	if n := strings.Count(e.logs.String(), "is not one in the pool"); n != 1 {
		t.Fatalf("logged %d times", n)
	}
	e.clock.add(NoRecoveryWait)
	r.Step(context.Background(), e.rows())
	if n := len(e.core.bodies("POST /leases")); n != 2 {
		t.Fatalf("asked %d times", n)
	}
}

// A dir whose login is the pool's is adopted, and its file is not rewritten: a free row is
// leased (and written back at once), else the dir shares it (written back after a refresh,
// naming the stored login it replaced).
func TestADirWithAPoolLoginIsAdoptedWithoutARewrite(t *testing.T) {
	for _, shared := range []bool{false, true} {
		t.Run(fmt.Sprint("shared=", shared), func(t *testing.T) {
			e := newEnv(t, false)
			e.core.shared["old"] = shared
			before, _ := os.ReadFile(filepath.Join(e.cfg, ".credentials.json"))
			r := e.rotator()
			r.Step(context.Background(), e.rows())
			r.Step(context.Background(), e.rows())
			want := []string{"POST /leases", "PUT /leases/old"}
			if shared {
				want = []string{"POST /leases"}
			}
			equalKeys(t, e.core.keys(), want)
			if b := e.core.bodies("POST /leases")[0].body; b["holds_sha256"] != refreshSHA([]byte(oldLogin)) {
				t.Errorf("adoption body %v", b)
			}
			after, _ := os.ReadFile(filepath.Join(e.cfg, ".credentials.json"))
			if string(before) != string(after) {
				t.Fatalf("the file was rewritten: %s", after)
			}
			st := e.state0()
			if st.Lease == nil || st.Lease.CredentialID != "old" || st.Lease.Shared != shared {
				t.Fatalf("state %+v", st)
			}
			// A refresh is written back; a shared use names the refresh token it replaced.
			e.core.reset()
			time.Sleep(10 * time.Millisecond)
			e.setLogin(oldRefreshed)
			r.Step(context.Background(), e.rows())
			wb := e.core.bodies("PUT /leases/old")
			if len(wb) != 1 {
				t.Fatalf("write-backs %v", e.core.keys())
			}
			if shared && (wb[0].body["config_dir"] != e.cfg || wb[0].body["previous_sha256"] != refreshSHA([]byte(oldLogin)) ||
				wb[0].body["lease_epoch"] != nil) {
				t.Errorf("shared write-back %v", wb[0].body)
			}
			if !shared && wb[0].body["lease_epoch"] != float64(7) {
				t.Errorf("lease write-back %v", wb[0].body)
			}
		})
	}
}

// With no free login, a rate limit moves the dir to a shared working login: installed, the
// old lease released, the rotation recorded.
func TestRateLimitWithNoFreeLoginMovesToASharedOne(t *testing.T) {
	e := newEnv(t, true)
	e.core.leases = []string{"new"}
	e.core.shared["new"] = true
	r := e.rotator()
	e.start(r)
	e.appendLine(usageLimitLine, limitUUID, clockStart.Add(-time.Minute))
	r.Step(context.Background(), e.rows())
	equalKeys(t, e.core.keys(), []string{"POST /events", "POST /leases", "PUT /leases/old", "DELETE /leases/old", "POST /rotations"})
	if e.login() != newLogin {
		t.Fatalf("file %s", e.login())
	}
	st := e.state0()
	if st.Lease == nil || st.Lease.CredentialID != "new" || !st.Lease.Shared || st.Lease.ConfigDir != e.cfg ||
		st.Lease.StoredSHA != refreshSHA([]byte(newLogin)) {
		t.Fatalf("state %+v", st)
	}
	// The shared use is never renewed; a refresh is written back over the stored login.
	e.core.reset()
	e.clock.add(2 * RenewEvery)
	time.Sleep(10 * time.Millisecond)
	e.setLogin(newRefreshed)
	r.Step(context.Background(), e.rows())
	// The session that stopped on the limit is told to continue (#7990).
	equalKeys(t, e.core.keys(), []string{"PUT /leases/new", rotationPut, continueCall})
	wb := e.core.bodies("PUT /leases/new")[0].body
	if wb["previous_sha256"] != refreshSHA([]byte(newLogin)) || wb["config_dir"] != e.cfg {
		t.Errorf("write-back %v", wb)
	}
	// Released, a shared use names its dir, not an epoch.
	e.core.reset()
	r.release(context.Background(), r.dirs[0], st.Lease.Held)
	if d := e.core.bodies("DELETE /leases/new"); len(d) != 1 {
		t.Fatalf("release %v", e.core.keys())
	}
}

// 409 older-login on a shared write-back: another machine refreshed the login, so fleetd
// installs the stored one.
func TestAnOlderSharedLoginGetsTheStoredOne(t *testing.T) {
	e := sharedEnv(t)
	r := e.rotator()
	e.start(r)
	e.core.queue("PUT /leases/new", answer{status: 409, reason: "older-login"})
	e.core.leases = []string{"new"}
	e.core.stored["new"] = newRefreshed
	time.Sleep(10 * time.Millisecond)
	e.setLogin(`{"accessToken":"new-access-tok3","refreshToken":"new-refresh-tok3","accountUuid":"acct-b","organizationUuid":"org-new"}`)
	r.Step(context.Background(), e.rows())
	equalKeys(t, e.core.keys(), []string{"PUT /leases/new", "POST /leases"})
	if e.login() != newRefreshed {
		t.Fatalf("file %s", e.login())
	}
	if st := e.state0(); st.Lease.StoredSHA != refreshSHA([]byte(newRefreshed)) {
		t.Errorf("state %+v", st)
	}
	// The installed login is the one fleetd knows: the next step sends no write-back of it.
	e.core.reset()
	r.Step(context.Background(), e.rows())
	equalKeys(t, e.core.keys(), nil)
}

// With --no-rotate, a write-back core does not take (older-login) is sent once, not at every
// step, and the dir keeps its login.
func TestNoRotateOlderSharedLoginIsSentOnce(t *testing.T) {
	e := sharedEnv(t)
	e.opts.NoRotate = true
	r := e.rotator()
	e.start(r)
	e.core.queue("PUT /leases/new", answer{status: 409, reason: "older-login"}, answer{status: 409, reason: "older-login"})
	time.Sleep(10 * time.Millisecond)
	refreshed := `{"accessToken":"new-access-tok3","refreshToken":"new-refresh-tok3","accountUuid":"acct-b","organizationUuid":"org-new"}`
	e.setLogin(refreshed)
	r.Step(context.Background(), e.rows())
	r.Step(context.Background(), e.rows())
	equalKeys(t, e.core.keys(), []string{"PUT /leases/new"})
	if e.login() != refreshed {
		t.Fatalf("file %s", e.login())
	}
}

// sharedEnv is a machine whose dir has a shared use of "new", whose login is in the dir.
func sharedEnv(t *testing.T) *env {
	e := newEnv(t, false)
	e.setLogin(newLogin)
	st := dirState{ConfigDir: e.cfg, Lease: &heldLease{Held: Held{CredentialID: "new", Shared: true, ConfigDir: e.cfg},
		Epoch: 3, Since: clockStart.Add(-time.Hour), AccountUUID: "acct-b", StoredSHA: refreshSHA([]byte(newLogin))}}
	if err := writeJSON(statePath(e.state, e.cfg), st); err != nil {
		t.Fatal(err)
	}
	e.core.shared["new"] = true
	return e
}

// authLine is an authentication_failed entry: the billing_error fixture with its error and text
// changed (no real transcript of one is in testdata).
func authLine(t *testing.T, uuid string, at time.Time) string {
	t.Helper()
	var m map[string]any
	_ = json.Unmarshal([]byte(line(t, "testdata/billing_error.jsonl", uuid, at)), &m)
	m["error"] = "authentication_failed"
	m["message"] = map[string]any{"content": []any{map[string]any{"text": "Invalid authentication credentials"}}}
	out, _ := json.Marshal(m)
	return string(out) + "\n"
}

func (e *env) appendRaw(s string) {
	e.t.Helper()
	f, err := os.OpenFile(e.transcript, os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		e.t.Fatal(err)
	}
	defer f.Close()
	if _, err := f.WriteString(s); err != nil {
		e.t.Fatal(err)
	}
}

// An authentication failure first fetches the pool's login: when another machine's refresh
// rotated it, fleetd installs the new one and reports no failure; when the pool has the dir's
// own login, the failure is sent, with the refresh token's hash for a shared use.
func TestAnAuthFailureFetchesThePoolsLoginFirst(t *testing.T) {
	t.Run("rotated", func(t *testing.T) {
		e := sharedEnv(t)
		r := e.rotator()
		e.start(r)
		e.core.leases = []string{"new"}
		e.core.stored["new"] = newRefreshed
		e.appendRaw(authLine(t, limitUUID, clockStart.Add(-time.Minute)))
		r.Step(context.Background(), e.rows())
		equalKeys(t, e.core.keys(), []string{"POST /leases"})
		if e.login() != newRefreshed {
			t.Fatalf("file %s", e.login())
		}
	})
	t.Run("failed", func(t *testing.T) {
		e := sharedEnv(t)
		r := e.rotator()
		e.start(r)
		e.core.leases = []string{"new"}
		e.appendRaw(authLine(t, limitUUID, clockStart.Add(-time.Minute)))
		r.Step(context.Background(), e.rows())
		equalKeys(t, e.core.keys(), []string{"POST /leases", "POST /events"})
		ev := e.core.bodies("POST /events")[0].body
		if ev["kind"] != "permanent" || ev["holds_sha256"] != refreshSHA([]byte(newLogin)) {
			t.Errorf("event %v", ev)
		}
		if b := e.core.bodies("POST /leases")[0].body; b["holding_only"] != true {
			t.Errorf("the refetch may take a new login: %v", b)
		}
	})
	// The dir holds nothing in core (#8751): core answers 409 holds-nothing and takes nothing, so
	// fleetd releases nothing, treats the use as lost and sends the failure.
	t.Run("holds nothing", func(t *testing.T) {
		e := sharedEnv(t)
		r := e.rotator()
		e.start(r)
		e.core.holdsNothing = true
		e.appendRaw(authLine(t, limitUUID, clockStart.Add(-time.Minute)))
		r.Step(context.Background(), e.rows())
		keys := e.core.keys()
		if len(keys) < 2 || keys[0] != "POST /leases" || keys[1] != "POST /events" {
			t.Fatalf("keys %v", keys)
		}
		for _, k := range keys {
			if strings.HasPrefix(k, "DELETE ") {
				t.Errorf("a refetch released a lease: %v", keys)
			}
		}
		if e.login() != newLogin {
			t.Fatalf("file %s", e.login())
		}
	})
	// A core before #8751 refuses holding_only: the refetch is sent again without it.
	t.Run("older core", func(t *testing.T) {
		e := sharedEnv(t)
		r := e.rotator()
		e.start(r)
		e.core.noHoldingOnly = true
		e.core.leases = []string{"new"}
		e.appendRaw(authLine(t, limitUUID, clockStart.Add(-time.Minute)))
		r.Step(context.Background(), e.rows())
		equalKeys(t, e.core.keys(), []string{"POST /leases", "POST /leases", "POST /events"})
		if b := e.core.bodies("POST /leases")[1].body; b["holding_only"] != nil {
			t.Errorf("resend %v", b)
		}
	})
	// Core no longer holds the dir's use and answers another row: fleetd installs nothing,
	// releases that answer, treats the use as lost, and sends the failure of the old row. The
	// lost use then adopts the dir's own login again, by its hash.
	t.Run("another row", func(t *testing.T) {
		e := sharedEnv(t)
		r := e.rotator()
		e.start(r)
		e.core.leases = []string{"third"}
		e.appendRaw(authLine(t, limitUUID, clockStart.Add(-time.Minute)))
		r.Step(context.Background(), e.rows())
		equalKeys(t, e.core.keys(), []string{"POST /leases", "DELETE /leases/third", "POST /events", "POST /leases"})
		if e.login() != newLogin {
			t.Fatalf("file %s", e.login())
		}
		ev := e.core.bodies("POST /events")[0].body
		if ev["credential_id"] != "new" || ev["kind"] != "permanent" {
			t.Errorf("event %v", ev)
		}
		leases := e.core.bodies("POST /leases")
		if leases[0].body["holds_sha256"] != nil || leases[1].body["holds_sha256"] != refreshSHA([]byte(newLogin)) {
			t.Errorf("leases %v", leases)
		}
		if st := e.state0(); st.Lease == nil || st.Lease.CredentialID != "new" {
			t.Errorf("state %+v", st)
		}
	})
	t.Run("core down", func(t *testing.T) {
		e := sharedEnv(t)
		r := e.rotator()
		e.start(r)
		e.core.queue("POST /leases", answer{status: 503}, answer{status: 503})
		e.core.leases = []string{"new"}
		e.appendRaw(authLine(t, limitUUID, clockStart.Add(-time.Minute)))
		r.Step(context.Background(), e.rows())
		if contains(e.core.keys(), "POST /events") {
			t.Fatal("the failure was sent before the login was fetched again")
		}
		e.clock.add(AuthCheckMax)
		r.Step(context.Background(), e.rows())
		if !contains(e.core.keys(), "POST /events") {
			t.Fatalf("the failure was never sent: %v", e.core.keys())
		}
	})
}

// Asked again after an authentication failure, core answers the dir's own row with no login:
// the row is disabled or cooling down. fleetd installs nothing, keeps the dir's login, and
// sends the failure at once.
func TestAnAuthFailureOnAWithheldRowIsSentAtOnce(t *testing.T) {
	for _, at := range []string{"", clockStart.Add(time.Hour).Format(time.RFC3339)} {
		e := sharedEnv(t)
		r := e.rotator()
		e.start(r)
		e.core.leases = []string{"new"}
		e.core.withheld["new"] = at
		e.appendRaw(authLine(t, limitUUID, clockStart.Add(-time.Minute)))
		r.Step(context.Background(), e.rows())
		equalKeys(t, e.core.keys(), []string{"POST /leases", "POST /events"})
		if e.login() != newLogin {
			t.Fatalf("file %s", e.login())
		}
		ev := e.core.bodies("POST /events")[0].body
		if ev["credential_id"] != "new" || ev["kind"] != "permanent" {
			t.Errorf("event %v", ev)
		}
		if st := e.state0(); st.Lease == nil || st.Lease.CredentialID != "new" {
			t.Errorf("state %+v", st)
		}
	}
}

// An authentication failure held while core is down is still sent, once, when core then says
// the lease has ended (lease-stale) at a renewal or at a write-back.
func TestAHeldAuthFailureIsSentWhenTheLeaseIsLost(t *testing.T) {
	for _, tc := range []struct {
		name  string
		prime func(e *env)
	}{
		{"renew", func(e *env) {
			e.clock.add(RenewEvery)
			e.core.queue("POST /leases/old/renew", answer{status: 409, reason: "lease-stale"})
		}},
		{"write-back", func(e *env) {
			e.setLogin(`{"accessToken":"old-access-tok-2","refreshToken":"old-refresh-tok-2","accountUuid":"acct-a"}`)
			e.core.queue("PUT /leases/old", answer{status: 409, reason: "lease-stale"})
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := newEnv(t, true)
			r := e.rotator()
			e.start(r)
			e.core.queue("POST /leases", answer{status: 503})
			e.appendRaw(authLine(t, limitUUID, clockStart.Add(-time.Minute)))
			r.Step(context.Background(), e.rows())
			if contains(e.core.keys(), "POST /events") {
				t.Fatal("the failure was sent before the login was fetched again")
			}
			tc.prime(e)
			r.Step(context.Background(), e.rows())
			e.clock.add(AuthCheckMax)
			r.Step(context.Background(), e.rows())
			ev := e.core.bodies("POST /events")
			if len(ev) != 1 {
				t.Fatalf("events sent %d times: %v", len(ev), e.core.keys())
			}
			if ev[0].body["credential_id"] != "old" || ev[0].body["entry_uuid"] != limitUUID {
				t.Errorf("event %v", ev[0].body)
			}
			if ev[0].body["config_dir"] != e.cfg {
				t.Errorf("config_dir %v, want %q", ev[0].body["config_dir"], e.cfg)
			}
		})
	}
}

// A login with no organization, in its row or in itself, approves no account move:
// Claude Code's key needs the organization.
func TestRotationNoOrgApprovesNothing(t *testing.T) {
	e := newEnv(t, true)
	e.core.leases = []string{"third"}
	r := e.rotator()
	e.start(r)
	e.appendLine(usageLimitLine, limitUUID, clockStart.Add(-time.Minute))
	r.Step(context.Background(), e.rows())
	cj, _ := os.ReadFile(filepath.Join(e.cfg, ".claude.json"))
	var home map[string]any
	_ = json.Unmarshal(cj, &home)
	if fmt.Sprint(home["oauthAccount"]) != "map[accountUuid:acct-c emailAddress:third@example.com]" {
		t.Fatalf("the rotation did not reach step 6: %s", cj)
	}
	if _, ok := home["approvedAccountMoves"]; ok {
		t.Errorf(".claude.json has approvedAccountMoves: %s", cj)
	}
}

// At rotation core answers withheld: a successor the dir already held (an earlier answer that
// never arrived) is disabled or cooling down. A withheld answer takes nothing new (#8751), so
// that holding is fleetd's to end: it releases it, changes nothing else, and asks again a
// minute later, when core picks a usable row.
func TestRotationToAWithheldRowReleasesIt(t *testing.T) {
	e := newEnv(t, true)
	e.core.leases = []string{"new", "third"}
	e.core.withheld["new"] = clockStart.Add(30 * time.Minute).Format(time.RFC3339)
	r := e.rotator()
	e.start(r)
	e.appendLine(usageLimitLine, limitUUID, clockStart.Add(-time.Minute))
	r.Step(context.Background(), e.rows())
	equalKeys(t, e.core.keys(), []string{"POST /events", "POST /leases", "DELETE /leases/new"})
	if e.login() != oldLogin {
		t.Fatalf("file %s", e.login())
	}
	if st := e.state0(); st.Lease == nil || st.Lease.CredentialID != "old" || st.Next != nil {
		t.Errorf("state %+v", st)
	}
	e.clock.add(RotateEvery)
	r.Step(context.Background(), e.rows())
	if e.login() != thirdLogin {
		t.Fatalf("no rotation after the release: %v", e.core.keys())
	}
}

// A dir with no login that core answers withheld (a holding from an earlier answer that never
// arrived) releases that holding, installs nothing, and asks again a minute later (#8751).
func TestADirWithNoLoginReleasesAWithheldHolding(t *testing.T) {
	for _, shared := range []bool{false, true} {
		t.Run(fmt.Sprint("shared=", shared), func(t *testing.T) {
			e := newEnv(t, false)
			if err := os.Remove(filepath.Join(e.cfg, ".credentials.json")); err != nil {
				t.Fatal(err)
			}
			e.core.shared["new"] = shared
			e.core.leases = []string{"new", "third"}
			e.core.withheld["new"] = ""
			r := e.rotator()
			r.Step(context.Background(), e.rows())
			equalKeys(t, e.core.keys(), []string{"POST /leases", "DELETE /leases/new"})
			if exists(filepath.Join(e.cfg, ".credentials.json")) {
				t.Fatal("a login was installed")
			}
			if st := e.state0(); st.Lease != nil || st.Next != nil {
				t.Errorf("state %+v", st)
			}
			e.clock.add(RotateEvery)
			r.Step(context.Background(), e.rows())
			if e.login() != thirdLogin {
				t.Fatalf("no install after the release: %v", e.core.keys())
			}
		})
	}
}

// An adoption core answers withheld (the dir's login is cooling down) is recorded, so its
// refreshes are written back and it can be released, but it is not used as a working login:
// fleetd rotates the dir to a usable one at the next attempt (#8751).
func TestAWithheldAdoptionRotatesAway(t *testing.T) {
	e := newEnv(t, false)
	e.core.withheld["old"] = clockStart.Add(time.Hour).Format(time.RFC3339)
	e.core.leases = []string{"new"}
	r := e.rotator()
	r.Step(context.Background(), e.rows())
	if b := e.core.bodies("POST /leases"); len(b) != 1 || b[0].body["holds_sha256"] == nil {
		t.Fatalf("leases %v", e.core.keys())
	}
	if st := e.state0(); st.Lease == nil || st.Lease.CredentialID != "old" {
		t.Fatalf("state %+v", st)
	}
	if e.login() != oldLogin {
		t.Fatalf("file %s", e.login())
	}
	e.clock.add(RotateEvery)
	r.Step(context.Background(), e.rows())
	if e.login() != newLogin {
		t.Fatalf("no rotation away from the withheld adoption: %v", e.core.keys())
	}
	if st := e.state0(); st.Lease == nil || st.Lease.CredentialID != "new" {
		t.Errorf("state %+v", st)
	}
}

// A withheld adoption whose recovers_at passes before a rotation keeps the dir's login.
func TestAWithheldAdoptionThatRecoversIsKept(t *testing.T) {
	e := newEnv(t, false)
	e.core.withheld["old"] = clockStart.Add(30 * time.Second).Format(time.RFC3339)
	r := e.rotator()
	r.Step(context.Background(), e.rows())
	e.core.reset()
	e.clock.add(RotateEvery)
	r.Step(context.Background(), e.rows())
	if len(e.core.bodies("POST /leases")) != 0 || e.login() != oldLogin {
		t.Fatalf("rotated after recovers_at: %v", e.core.keys())
	}
}

// An answer that names no credential is an error, login or not.
func TestALeaseWithNoCredentialIDIsAnError(t *testing.T) {
	e := newEnv(t, false)
	e.core.raw = `{"mode":"lease","lease":{"credential":{"epoch":3},"lease_epoch":7,"login":null},"shared":null,"recovers_at":null}`
	if _, err := e.opts.Core.Lease(context.Background(), e.cfg, nil); err == nil {
		t.Fatal("no error for a lease with no credential id")
	}
}

func TestDirWithNoLoginGetsALease(t *testing.T) {
	e := newEnv(t, false)
	if err := os.Remove(filepath.Join(e.cfg, ".credentials.json")); err != nil {
		t.Fatal(err)
	}
	e.core.leases = []string{"new"}
	r := e.rotator()
	r.Step(context.Background(), e.rows())
	equalKeys(t, e.core.keys(), []string{"POST /leases", "POST /rotations"})
	if e.login() != newLogin {
		t.Fatal("no login installed")
	}
	if fi, _ := os.Stat(filepath.Join(e.cfg, ".credentials.json")); fi.Mode().Perm() != 0o600 {
		t.Errorf("mode %v", fi.Mode().Perm())
	}
}

func TestNoRotateSendsEventsOnly(t *testing.T) {
	e := newEnv(t, true)
	e.core.leases = []string{"new"}
	e.opts.NoRotate = true
	r := e.rotator()
	e.start(r)
	e.appendLine(usageLimitLine, limitUUID, clockStart.Add(-time.Minute))
	r.Step(context.Background(), e.rows())
	equalKeys(t, e.core.keys(), []string{"POST /events"})
	if e.login() != oldLogin {
		t.Fatal("the login changed with --no-rotate")
	}
}

func TestResumeAfterAStopMidRotation(t *testing.T) {
	for _, renamed := range []bool{true, false} {
		t.Run(fmt.Sprint("renamed=", renamed), func(t *testing.T) {
			e := newEnv(t, true)
			st := e.state0()
			st.Next = &heldLease{Held: Held{CredentialID: "new", LeaseEpoch: 7}, Epoch: 3, AccountUUID: "acct-b"}
			st.NextLogin = loginHash([]byte(newLogin))
			if err := writeJSON(statePath(e.state, e.cfg), st); err != nil {
				t.Fatal(err)
			}
			if renamed {
				e.setLogin(newLogin)
			}
			r := e.rotator()
			r.Step(context.Background(), e.rows())
			k := e.core.keys()
			want, keep := "DELETE /leases/new", "old"
			if renamed {
				want, keep = "DELETE /leases/old", "new"
			}
			if len(k) == 0 || k[0] != want {
				t.Fatalf("calls %v", k)
			}
			if got := e.state0(); got.Lease == nil || got.Lease.CredentialID != keep || got.Next != nil {
				t.Fatalf("state %+v", got)
			}
		})
	}
}

// A shared use lapses (core down, or fleetd stopped, for over 15 minutes) while Claude Code
// refreshes the dir's login, so the refresh token core stores is dead. fleetd adopts the row
// again by the stored token's SHA-256 (kept across the loss and a restart), then writes the
// dir's newer login back over it: the live login reaches the pool and the dir holds the row.
func TestALapsedUseReAdoptsByTheStoredTokenAndWritesTheNewerLoginBack(t *testing.T) {
	check := func(t *testing.T, e *env) {
		t.Helper()
		adopt := e.core.bodies("POST /leases")
		if len(adopt) == 0 || adopt[0].body["holds_sha256"] != refreshSHA([]byte(newLogin)) {
			t.Fatalf("adoptions %v", adopt)
		}
		wb := e.core.bodies("PUT /leases/new")
		if len(wb) == 0 {
			t.Fatalf("no write-back: %v", e.core.keys())
		}
		last := wb[len(wb)-1].body
		if last["previous_sha256"] != refreshSHA([]byte(newLogin)) || last["config_dir"] != e.cfg {
			t.Errorf("write-back %v", last)
		}
		e.core.mu.Lock()
		stored := e.core.loginOf("new")
		e.core.mu.Unlock()
		if stored != newRefreshed {
			t.Errorf("core stores %s", stored)
		}
		st := e.state0()
		if st.Lease == nil || st.Lease.CredentialID != "new" || !st.Lease.Shared ||
			st.Lease.StoredSHA != refreshSHA([]byte(newRefreshed)) || st.LostStoredSHA != "" {
			t.Fatalf("state %+v", st)
		}
		if e.login() != newRefreshed {
			t.Fatalf("file %s", e.login())
		}
	}
	t.Run("lease-stale on the write-back", func(t *testing.T) {
		e := sharedEnv(t)
		e.core.strict = true
		r := e.rotator()
		e.start(r)
		e.core.queue("PUT /leases/new", answer{status: 409, reason: "lease-stale"})
		time.Sleep(10 * time.Millisecond)
		e.setLogin(newRefreshed)
		r.Step(context.Background(), e.rows())
		r.Step(context.Background(), e.rows())
		equalKeys(t, e.core.keys(), []string{"PUT /leases/new", "POST /leases", "PUT /leases/new"})
		check(t, e)
	})
	t.Run("lease-stale, then a restart", func(t *testing.T) {
		e := sharedEnv(t)
		e.core.strict = true
		r := e.rotator()
		e.start(r)
		e.core.queue("PUT /leases/new", answer{status: 409, reason: "lease-stale"})
		e.core.queue("POST /leases", answer{status: 503})
		time.Sleep(10 * time.Millisecond)
		e.setLogin(newRefreshed)
		r.Step(context.Background(), e.rows())
		if st := e.state0(); st.Lease != nil || st.LostStoredSHA != refreshSHA([]byte(newLogin)) {
			t.Fatalf("state after the loss %+v", st)
		}
		r.Close()
		e.core.reset()
		r = e.rotator()
		r.Step(context.Background(), e.rows())
		r.Step(context.Background(), e.rows())
		equalKeys(t, e.core.keys(), []string{"POST /leases", "PUT /leases/new"})
		check(t, e)
	})
	t.Run("a restart", func(t *testing.T) {
		e := sharedEnv(t)
		e.core.strict = true
		e.setLogin(newRefreshed)
		r := e.rotator()
		r.Step(context.Background(), e.rows())
		equalKeys(t, e.core.keys(), []string{"POST /leases", "PUT /leases/new"})
		check(t, e)
	})
	t.Run("the stored token is not held either", func(t *testing.T) {
		// Another machine wrote the dir's login back already: the adoption by the stored hash is
		// not-held, and the one by the file's own hash takes the row.
		e := sharedEnv(t)
		e.core.strict = true
		e.core.stored["new"] = newRefreshed
		e.setLogin(newRefreshed)
		r := e.rotator()
		r.Step(context.Background(), e.rows())
		adopt := e.core.bodies("POST /leases")
		if len(adopt) != 2 || adopt[0].body["holds_sha256"] != refreshSHA([]byte(newLogin)) ||
			adopt[1].body["holds_sha256"] != refreshSHA([]byte(newRefreshed)) {
			t.Fatalf("adoptions %v", adopt)
		}
		if st := e.state0(); st.Lease == nil || st.Lease.CredentialID != "new" {
			t.Fatalf("state %+v", st)
		}
	})
}

// Held authentication failures are in the state file: a restart inside AuthCheckMax keeps them,
// and they are sent once the window ends.
func TestHeldAuthFailuresSurviveARestart(t *testing.T) {
	e := sharedEnv(t)
	r := e.rotator()
	e.start(r)
	e.core.queue("POST /leases", answer{status: 503})
	e.appendRaw(authLine(t, limitUUID, clockStart))
	r.Step(context.Background(), e.rows())
	if st := e.state0(); len(st.AuthHeld) != 1 {
		t.Fatalf("state %+v", st)
	}
	r.Close()
	e.core.reset()
	e.core.queue("POST /leases", answer{status: 503}, answer{status: 503})
	e.clock.add(AuthCheckMax)
	r = e.rotator()
	r.Step(context.Background(), e.rows())
	if ev := e.core.bodies("POST /events"); len(ev) != 1 || ev[0].body["entry_uuid"] != limitUUID {
		t.Fatalf("events %v", e.core.keys())
	}
	if st := e.state0(); len(st.AuthHeld) != 0 {
		t.Fatalf("state %+v", st)
	}
}

// An event names the config dir whose transcript produced it: the string POST /leases names.
func TestAnEventNamesItsConfigDir(t *testing.T) {
	e := newEnv(t, true)
	r := e.rotator()
	e.start(r)
	e.appendLine("testdata/billing_error.jsonl", limitUUID, clockStart.Add(-time.Minute))
	r.Step(context.Background(), e.rows())
	ev := e.core.bodies("POST /events")
	if len(ev) != 1 {
		t.Fatalf("events %v", e.core.keys())
	}
	if ev[0].body["config_dir"] != e.cfg {
		t.Errorf("config_dir %v, want %q", ev[0].body["config_dir"], e.cfg)
	}
}

// A held authentication failure from a state file written before events named their dir has
// no config_dir: it is sent as it was kept, without one.
func TestAHeldAuthFailureFromAnOldStateFileIsSentWithoutADir(t *testing.T) {
	e := newEnv(t, true)
	old := `{"config_dir":` + strconv.Quote(e.cfg) + `,` +
		`"lease":{"credential_id":"old","lease_epoch":1,"epoch":2,"since":"` + clockStart.Add(-time.Hour).Format(time.RFC3339) + `","account_uuid":"acct-a"},` +
		`"auth_held":[{"machine_id":"","entry_uuid":"` + limitUUID + `","session_id":"` + sessionID + `",` +
		`"credential_id":"old","epoch":2,"kind":"permanent","reason":"authentication_failed"}],` +
		`"auth_since":"` + clockStart.Add(-AuthCheckMax).Format(time.RFC3339) + `"}`
	writeFile(t, statePath(e.state, e.cfg), old, 0o600)
	e.core.queue("POST /leases", answer{status: 503})
	r := e.rotator()
	r.Step(context.Background(), e.rows())
	ev := e.core.bodies("POST /events")
	if len(ev) != 1 || ev[0].body["entry_uuid"] != limitUUID {
		t.Fatalf("events %v", e.core.keys())
	}
	if _, ok := ev[0].body["config_dir"]; ok {
		t.Errorf("an old held failure was sent with config_dir %v", ev[0].body["config_dir"])
	}
}

// A core that takes no config_dir on POST /events (before #8611) refuses one with a 422 that
// names it. fleetd sends the event again without it, so the event is not lost.
func TestAnOlderCoreGetsTheEventWithoutItsDir(t *testing.T) {
	e := newEnv(t, true)
	e.core.noEventDir = true
	r := e.rotator()
	e.start(r)
	e.appendLine("testdata/billing_error.jsonl", limitUUID, clockStart.Add(-time.Minute))
	r.Step(context.Background(), e.rows())
	ev := e.core.bodies("POST /events")
	if len(ev) != 2 {
		t.Fatalf("events %v", e.core.keys())
	}
	if ev[0].body["config_dir"] != e.cfg {
		t.Errorf("first config_dir %v", ev[0].body["config_dir"])
	}
	if _, ok := ev[1].body["config_dir"]; ok || ev[1].body["entry_uuid"] != limitUUID {
		t.Errorf("resend %v", ev[1].body)
	}
	if !e.core.events[limitUUID] {
		t.Error("core did not store the event")
	}
}

// #8853: only a 422 that names config_dir is sent again without it. A 422 that names
// another field is core's refusal of the event, so it is final: one send, and nothing waits.
func TestAnEventRefusedForAnotherFieldIsNotSentAgain(t *testing.T) {
	e := newEnv(t, true)
	e.core.refuseEventField = "kind"
	r := e.rotator()
	e.start(r)
	e.appendLine("testdata/billing_error.jsonl", limitUUID, clockStart.Add(-time.Minute))
	r.Step(context.Background(), e.rows())
	ev := e.core.bodies("POST /events")
	if len(ev) != 1 {
		t.Fatalf("events %v", e.core.keys())
	}
	if ev[0].body["config_dir"] != e.cfg {
		t.Errorf("config_dir %v", ev[0].body["config_dir"])
	}
	if len(r.outbox) != 0 {
		t.Errorf("outbox %d, want the refused event not queued again", len(r.outbox))
	}
}
