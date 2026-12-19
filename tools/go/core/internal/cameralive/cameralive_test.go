package cameralive

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

func TestMain(m *testing.M) { testdb.Main(m) }

const printer = "0b5c6e6c-2f7a-4a43-9e83-3f0a6f1d2a10"

// Python's api/camera.py edge_order for these printers (computed with it on 2026-12-19): every
// API pod, Python's or core's, must send a printer to the same edge pod.
func TestEdgeOrderIsPythons(t *testing.T) {
	for _, c := range []struct {
		printer     string
		three, five []int
	}{
		{"0b5c6e6c-2f7a-4a43-9e83-3f0a6f1d2a10", []int{0, 1, 2}, []int{3, 0, 4, 1, 2}},
		{"7d1e2f3a-4b5c-4d6e-8f70-819293a4b5c6", []int{2, 1, 0}, []int{2, 1, 4, 0, 3}},
		{"a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d", []int{2, 0, 1}, []int{2, 4, 0, 1, 3}},
		{"00000000-0000-0000-0000-000000000000", []int{1, 2, 0}, []int{4, 1, 2, 3, 0}},
	} {
		if got := EdgeOrder(c.printer, 3); !slices.Equal(got, c.three) {
			t.Errorf("%s of 3: %v, want %v", c.printer, got, c.three)
		}
		if got := EdgeOrder(c.printer, 5); !slices.Equal(got, c.five) {
			t.Errorf("%s of 5: %v, want %v", c.printer, got, c.five)
		}
	}
}

func TestPrinterUUIDTakesPythonsForms(t *testing.T) {
	for in, want := range map[string]string{
		"{0B5C6E6C-2F7A-4A43-9E83-3F0A6F1D2A10}":    printer,
		"urn:uuid:0b5c6e6c2f7a4a439e833f0a6f1d2a10": printer,
		"0b5c-6e6c2f7a4a439e833f0a6f1d2a10":         printer,
		printer:                                     printer,
		"not-a-uuid":                                "",
		"0b5c6e6c-2f7a-4a43-9e83-3f0a6f1d2a1g":      "",
		"../" + printer:                             "",
	} {
		if got := PrinterUUID(in); got != want {
			t.Errorf("%q: %q, want %q", in, got, want)
		}
	}
}

// fakeEdge is an edge pod's MJPEG server: it checks the read user and streams frames.
type fakeEdge struct {
	*httptest.Server
	hits     atomic.Int32
	status   int
	frames   int
	gotPath  atomic.Value
	gotOther atomic.Value
	closed   chan struct{}
	once     sync.Once
}

func newFakeEdge(t *testing.T, status, frames int) *fakeEdge {
	e := &fakeEdge{status: status, frames: frames, closed: make(chan struct{})}
	e.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		e.hits.Add(1)
		e.gotPath.Store(r.URL.Path)
		e.gotOther.Store(r.Header.Get("Cookie") + r.Header.Get("X-Forwarded-For"))
		if user, pass, ok := r.BasicAuth(); !ok || user != "reader" || pass != "secret" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if e.status != http.StatusOK {
			w.WriteHeader(e.status)
			return
		}
		w.Header().Set("Content-Type", "multipart/x-mixed-replace; boundary=frame")
		w.Header().Set("Set-Cookie", "edge=1")
		w.WriteHeader(http.StatusOK)
		for i := 0; e.frames < 0 || i < e.frames; i++ {
			if _, err := fmt.Fprintf(w, "--frame\r\nContent-Type: image/jpeg\r\nContent-Length: 4\r\n\r\nJPG%d\r\n", i%10); err != nil {
				break
			}
			w.(http.Flusher).Flush()
			select {
			case <-r.Context().Done():
				e.once.Do(func() { close(e.closed) })
				return
			case <-time.After(10 * time.Millisecond):
			}
		}
	}))
	t.Cleanup(e.Server.Close)
	return e
}

func live(t *testing.T, edges []string, recorded bool) *Live {
	t.Helper()
	s := Settings{User: "reader", Pass: "secret"}
	for _, e := range edges {
		u, err := url.Parse(e)
		if err != nil {
			t.Fatal(err)
		}
		s.Edges = append(s.Edges, u)
	}
	return &Live{Settings: s, Recorded: func(context.Context, string) (bool, error) { return recorded, nil }}
}

func serve(l *Live) *httptest.Server {
	mux := http.NewServeMux()
	mux.Handle("GET /api/v1"+template, l)
	return httptest.NewServer(mux)
}

func get(t *testing.T, ctx context.Context, server *httptest.Server, id string) *http.Response {
	t.Helper()
	req, _ := http.NewRequestWithContext(ctx, "GET", server.URL+"/api/v1/camera/live/"+id+"/mjpeg", nil)
	req.Header.Set("Cookie", "scadbuddy_session=abc")
	req.Header.Set("X-Forwarded-For", "203.0.113.9")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { res.Body.Close() })
	return res
}

func problemType(t *testing.T, res *http.Response) string {
	t.Helper()
	var p struct {
		Type string `json:"type"`
	}
	body, _ := io.ReadAll(res.Body)
	if err := json.Unmarshal(body, &p); err != nil {
		t.Fatalf("%d %s", res.StatusCode, body)
	}
	return strings.TrimPrefix(p.Type, problems)
}

func TestTheStreamComesFromThePrintersEdgeWithTheReadUserOnly(t *testing.T) {
	edge := newFakeEdge(t, http.StatusOK, 5)
	server := serve(live(t, []string{edge.URL}, true))
	defer server.Close()
	res := get(t, context.Background(), server, "{"+strings.ToUpper(printer)+"}")
	if res.StatusCode != http.StatusOK {
		t.Fatalf("status %d", res.StatusCode)
	}
	for k, want := range map[string]string{
		"Content-Type":           "multipart/x-mixed-replace; boundary=frame",
		"Cache-Control":          "no-store",
		"X-Content-Type-Options": "nosniff",
		"X-Accel-Buffering":      "no",
		"Set-Cookie":             "",
	} {
		if got := res.Header.Get(k); got != want {
			t.Errorf("%s: %q, want %q", k, got, want)
		}
	}
	body, _ := io.ReadAll(res.Body)
	if strings.Count(string(body), "Content-Type: image/jpeg") != 5 {
		t.Fatalf("body %q", body)
	}
	if got := edge.gotPath.Load(); got != "/"+printer+"/mjpeg" {
		t.Fatalf("edge path %v", got)
	}
	if got := edge.gotOther.Load(); got != "" {
		t.Fatalf("the browser's headers reached the edge: %q", got)
	}
}

func TestAnEdgeThatDoesNotConnectPassesThePrinterToItsNext(t *testing.T) {
	edge := newFakeEdge(t, http.StatusOK, 1)
	// A port nothing listens on.
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	dead := "http://" + l.Addr().String()
	l.Close()
	order := EdgeOrder(printer, 2)
	edges := make([]string, 2)
	edges[order[0]], edges[order[1]] = dead, edge.URL
	server := serve(live(t, edges, true))
	defer server.Close()
	if res := get(t, context.Background(), server, printer); res.StatusCode != http.StatusOK {
		t.Fatalf("status %d", res.StatusCode)
	}
	if edge.hits.Load() != 1 {
		t.Fatalf("the next edge got %d requests", edge.hits.Load())
	}
}

func TestOnlyTheFirstEdgeServesAPrinterItReaches(t *testing.T) {
	first, second := newFakeEdge(t, http.StatusTooManyRequests, 0), newFakeEdge(t, http.StatusOK, 1)
	order := EdgeOrder(printer, 2)
	edges := make([]string, 2)
	edges[order[0]], edges[order[1]] = first.URL, second.URL
	server := serve(live(t, edges, true))
	defer server.Close()
	res := get(t, context.Background(), server, printer)
	if res.StatusCode != http.StatusTooManyRequests || res.Header.Get("Retry-After") == "" ||
		problemType(t, res) != "camera-live-busy" {
		t.Fatalf("status %d %v", res.StatusCode, res.Header)
	}
	if second.hits.Load() != 0 {
		t.Fatal("a refusal moved the printer to its next edge")
	}
}

func TestTheEdgesRefusalsAreProblems(t *testing.T) {
	for status, want := range map[int][2]any{
		http.StatusUnauthorized:        {http.StatusBadGateway, "camera-edge-refused"},
		http.StatusServiceUnavailable:  {http.StatusServiceUnavailable, "camera-live-busy"},
		http.StatusGatewayTimeout:      {http.StatusGatewayTimeout, "camera-live-no-frame"},
		http.StatusInternalServerError: {http.StatusBadGateway, "camera-edge-unreachable"},
	} {
		edge := newFakeEdge(t, status, 0)
		l := live(t, []string{edge.URL}, true)
		if status == http.StatusUnauthorized {
			l.Settings.Pass = "wrong"
		}
		server := serve(l)
		res := get(t, context.Background(), server, printer)
		if res.StatusCode != want[0] || problemType(t, res) != want[1] {
			t.Errorf("edge %d: %d", status, res.StatusCode)
		}
		server.Close()
	}
}

func TestNoEdgeOrNoRecordingIsAProblem(t *testing.T) {
	edge := newFakeEdge(t, http.StatusOK, 1)
	unset := live(t, nil, true)
	server := serve(unset)
	defer server.Close()
	if res := get(t, context.Background(), server, printer); res.StatusCode != http.StatusServiceUnavailable ||
		problemType(t, res) != "camera-edge-unset" {
		t.Fatalf("no edge: %d", res.StatusCode)
	}
	off := serve(live(t, []string{edge.URL}, false))
	defer off.Close()
	for _, id := range []string{printer, "not-a-uuid"} {
		if res := get(t, context.Background(), off, id); res.StatusCode != http.StatusNotFound ||
			problemType(t, res) != "camera-not-recorded" {
			t.Fatalf("%s: %d", id, res.StatusCode)
		}
	}
	if edge.hits.Load() != 0 {
		t.Fatal("a printer that is not recorded reached the edge")
	}
}

func TestARecordedYesIsKeptForRecordedKept(t *testing.T) {
	var calls atomic.Int32
	answer := true
	now := time.Unix(1000, 0)
	l := &Live{Recorded: func(context.Context, string) (bool, error) { calls.Add(1); return answer, nil },
		now: func() time.Time { return now }}
	for range 3 {
		if _, p := l.recorded(context.Background(), printer); p != nil {
			t.Fatal(p.Detail)
		}
	}
	if calls.Load() != 1 {
		t.Fatalf("%d reads, want 1", calls.Load())
	}
	answer = false
	now = now.Add(RecordedKept)
	if _, p := l.recorded(context.Background(), printer); p == nil {
		t.Fatal("recording turned off still served after RecordedKept")
	}
}

func TestTheBrowsersLeaveEndsTheEdgeRequest(t *testing.T) {
	edge := newFakeEdge(t, http.StatusOK, -1)
	server := serve(live(t, []string{edge.URL}, true))
	defer server.Close()
	ctx, cancel := context.WithCancel(context.Background())
	res := get(t, ctx, server, printer)
	buf := make([]byte, 64)
	if _, err := io.ReadAtLeast(res.Body, buf, 10); err != nil {
		t.Fatal(err)
	}
	cancel()
	select {
	case <-edge.closed:
	case <-time.After(5 * time.Second):
		t.Fatal("the edge request outlived the browser's")
	}
}

func TestASilentEdgeEndsTheStream(t *testing.T) {
	block := make(chan struct{})
	edge := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "multipart/x-mixed-replace; boundary=frame")
		w.WriteHeader(http.StatusOK)
		w.(http.Flusher).Flush()
		select {
		case <-block:
		case <-r.Context().Done():
		}
	}))
	defer edge.Close()
	l := live(t, []string{edge.URL}, true)
	l.Idle = 200 * time.Millisecond
	server := serve(l)
	defer server.Close()
	// Before server.Close, which waits for a stream the watchdog failed to end.
	defer close(block)
	done := make(chan error, 1)
	go func() {
		res := get(t, context.Background(), server, printer)
		_, err := io.ReadAll(res.Body)
		done <- err
	}()
	select {
	case err := <-done:
		if err != nil && !errors.Is(err, io.ErrUnexpectedEOF) {
			t.Logf("ended with %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("a silent edge kept the stream open")
	}
}

func TestFromEnvLeavesOutABadURL(t *testing.T) {
	env := map[string]string{
		"SCADBUDDY_CAMERA_EDGE_MJPEG_URL": "http://edge-0:8890/, ftp://x, http://u:p@edge-1:8890, http://edge-2:8890?x=1 ,https://edge-3",
		"SCADBUDDY_CAMERA_EDGE_READ_USER": " reader ",
		"SCADBUDDY_CAMERA_EDGE_READ_PASS": "p w",
	}
	s := FromEnv(func(k string) string { return env[k] })
	var got []string
	for _, u := range s.Edges {
		got = append(got, u.String())
	}
	if !slices.Equal(got, []string{"http://edge-0:8890", "https://edge-3"}) || s.User != "reader" || s.Pass != "p w" {
		t.Fatalf("%v %+v", got, s)
	}
}

// recordedPrinter inserts a printer that records unless a column says otherwise.
func recordedPrinter(t *testing.T, pool *pgxpool.Pool, kind string, recording bool, url string) string {
	t.Helper()
	var id string
	vp := any(nil)
	if kind != "physical" {
		vp = 7
	}
	err := pool.QueryRow(t.Context(), `INSERT INTO printers (id, serial, name, kind, bambuddy_vp_id, camera_recording,
		lan_host, lan_cert_sha256, access_code_sealed, access_code_dek_sealed, access_code_kek_id)
		VALUES (gen_random_uuid(), 'S-' || gen_random_uuid(), 'P', $1, $2, $3, '10.0.0.9', 'ab', '\x01', '\x02', 'k')
		RETURNING id::text`, kind, vp, recording).Scan(&id)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(t.Context(), `INSERT INTO printer_reports (printer_id, report, seen_at)
		VALUES ($1::uuid, jsonb_build_object('ipcam', jsonb_build_object('rtsp_url', $2::text)), now())`, id, url); err != nil {
		t.Fatal(err)
	}
	return id
}

func TestStoreRecordedIsCameraStoresRule(t *testing.T) {
	pool := testdb.New(t)
	recorded := StoreRecorded(pool)
	for _, c := range []struct {
		name      string
		kind      string
		recording bool
		url       string
		want      bool
	}{
		{"recorded", "physical", true, "rtsps://10.0.0.9:322/streaming/live/1", true},
		{"no port", "physical", true, "rtsps://10.0.0.9/streaming/live/1", true},
		{"recording off", "physical", false, "rtsps://10.0.0.9:322/streaming/live/1", false},
		{"plain rtsp", "physical", true, "rtsp://10.0.0.9:322/streaming/live/1", false},
		{"port out of range", "physical", true, "rtsps://10.0.0.9:70000/x", false},
		{"virtual printer", "bambuddy_virtual", true, "rtsps://10.0.0.9:322/x", false},
	} {
		id := recordedPrinter(t, pool, c.kind, c.recording, c.url)
		got, err := recorded(t.Context(), id)
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		if got != c.want {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
	}
	if got, err := recorded(t.Context(), "00000000-0000-0000-0000-000000000000"); err != nil || got {
		t.Fatalf("a printer that is not there: %v %v", got, err)
	}
}
