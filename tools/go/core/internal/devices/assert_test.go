package devices

import (
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/seal"
)

// vectorsPath is the backend's fixture, which Python's tests read too.
const vectorsPath = "../../../../../backend/tests/fixtures/device-assertion-vectors.json"

func TestAssertionMatchesTheVectors(t *testing.T) {
	raw, err := os.ReadFile(vectorsPath)
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		KEK  string `json:"kek"`
		Key  string `json:"key"`
		Good []struct {
			Route, Device, Task, Owner, Header string
			Expiry                             int64
		} `json:"good"`
	}
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	kek, _ := hex.DecodeString(v.KEK)
	key := (&seal.Keys{Current: seal.NewKEK(kek)}).Derive(AssertionKeyInfo)
	if hex.EncodeToString(key) != v.Key {
		t.Fatalf("derived key %x, want %s", key, v.Key)
	}
	if len(v.Good) == 0 {
		t.Fatal("no vectors")
	}
	for _, g := range v.Good {
		if got := Assertion(key, g.Route, g.Device, g.Task, g.Owner, time.Unix(g.Expiry, 0)); got != g.Header {
			t.Errorf("%s: %s, want %s", g.Owner, got, g.Header)
		}
	}
}

// fakePython is the Python API as the answer forward sees it: it records each request and
// answers status with body.
type fakePython struct {
	mu       sync.Mutex
	requests []*http.Request
	bodies   []string
	status   int
	body     string
	// mediaType is the answer's Content-Type; application/json when empty.
	mediaType string
	// headers are more answer headers.
	headers map[string]string
}

func (f *fakePython) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	b, _ := io.ReadAll(r.Body)
	f.mu.Lock()
	f.requests = append(f.requests, r)
	f.bodies = append(f.bodies, string(b))
	f.mu.Unlock()
	if f.mediaType == "" {
		f.mediaType = "application/json"
	}
	w.Header().Set("Content-Type", f.mediaType)
	for k, v := range f.headers {
		w.Header().Set(k, v)
	}
	w.WriteHeader(f.status)
	_, _ = w.Write([]byte(f.body))
}

func stringsReader(s string) io.Reader { return strings.NewReader(s) }

func (h *harness) python(status int, body string) *fakePython {
	f := &fakePython{status: status, body: body}
	h.store.Upstream = f
	return f
}

func TestTaskAnswerForwardsWithAnAssertion(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	h.task("t1", owner, "", "open", 10, "")
	py := h.python(200, `{"id":"t1","state":"answered"}`)
	req, _ := http.NewRequest("POST", h.pods[0].url+"/api/v1/devices/task-answer?id=t1",
		stringsReader(`{"answer":{"ok":true}}`))
	req.Header.Set("Authorization", "Bearer "+d.token)
	req.Header.Set("Cookie", "__Host-scadbuddy_session=x")
	req.Header.Set("Idempotency-Key", "k-1")
	req.Header.Set("X-ScadBuddy-Agent-Author", "token:p1")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(res.Body)
	res.Body.Close()
	expect(t, res.StatusCode, 200)
	expect(t, string(body), `{"id":"t1","state":"answered"}`)
	if len(py.requests) != 1 {
		t.Fatalf("%d requests to Python", len(py.requests))
	}
	got := py.requests[0]
	expect(t, got.Method, "POST")
	expect(t, got.URL.Path, "/api/v1/tasks/t1/answer")
	expect(t, py.bodies[0], `{"answer":{"ok":true}}`)
	expect(t, got.Header.Get("Idempotency-Key"), "k-1")
	for _, h := range []string{"Authorization", "Cookie", "X-ScadBuddy-Agent-Author"} {
		if got.Header.Get(h) != "" {
			t.Errorf("Python got the device's %s", h)
		}
	}
	key := h.store.Keys.Derive(AssertionKeyInfo)
	want := Assertion(key, RouteAnswer, d.id, "t1", owner, h.clock.now().Add(AssertionTTL))
	expect(t, got.Header.Get(AssertionHeader), want)
}

func TestTaskAnswerOfAnUnfollowedTaskIs404(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	h.task("t-other", "user:i#you", "", "open", 10, "")
	py := h.python(200, `{}`)
	got := h.do("POST", "/api/v1/devices/task-answer?id=t-other", d.token, `{"answer":{}}`)
	expectStatus(t, got, 404)
	expect(t, got.body["reason"], any("task_not_found"))
	h.sql(`INSERT INTO settings (name, value) VALUES ('device_task_answers', 'false')`)
	h.task("t-mine", owner, "", "open", 10, "")
	got = h.do("POST", "/api/v1/devices/task-answer?id=t-mine", d.token, `{"answer":{}}`)
	expectStatus(t, got, 403)
	expect(t, got.body["reason"], any("device_tasks_off"))
	if len(py.requests) != 0 {
		t.Fatalf("%d requests to Python", len(py.requests))
	}
}

func TestTaskAnswerPassesA409Through(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	// Answered on the web while the phone showed it.
	h.task("t1", "", "", "answered", 10, "")
	notOpen := `{"type":"https://scadbuddy.dev/problems/tasks/not-open","status":409,"state":"answered"}`
	h.python(409, notOpen)
	got := h.do("POST", "/api/v1/devices/task-answer?id=t1", d.token, `{"answer":{"ok":true}}`)
	expectStatus(t, got, 409)
	expect(t, got.raw, notOpen)
}
