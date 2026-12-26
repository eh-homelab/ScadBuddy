package printrecordings

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"go.temporal.io/sdk/temporal"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/blobstore"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/bus"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/stillurl"
	"github.com/eh-homelab/ScadBuddy/tools/go/pgkit/seal"
)

func TestTheStillSealOpensPythonsValuesAndNoOtherOnes(t *testing.T) {
	v := readSealVectors(t)
	key, _ := PresignKey(v.Secret)
	var req map[string]any
	nonce, err := openWith(key, v.SealedStillRequest, []byte(stillRequestAAD), &req)
	if err != nil || !reflect.DeepEqual(req, v.Request) {
		t.Fatalf("still request %v %v", req, err)
	}
	var answer map[string]any
	if err := openStillAnswer(key, nonce, v.SealedStillResponse, &answer); err != nil || !reflect.DeepEqual(answer, v.Response) {
		t.Fatalf("still answer %v %v", answer, err)
	}
	if err := openStillAnswer(key, nonce, v.SealedTimelapseResponse, &answer); err == nil {
		t.Fatal("a timelapse answer opened as a still answer")
	}
	if _, err := openWith(key, v.SealedStillRequest, []byte(timelapseRequestAAD), &req); err == nil {
		t.Fatal("a still request opened as a timelapse request")
	}
}

// stillSegment is the H2C's segment that started ago, as the recorders index it.
func stillSegment(t *testing.T, pool *pgxpool.Pool, name string, ago time.Duration) string {
	t.Helper()
	key := "rec/camera/" + h2c + "/" + name + ".mp4"
	if _, err := pool.Exec(t.Context(), `INSERT INTO camera_segments (printer_id, started_at, duration_ms,
		object_key, bytes, init_bytes, init_sha256, recorder) VALUES ($1::uuid, $2, 4000, $3, 1000, 100, 'a', 'r')`,
		h2c, time.Now().Add(-ago), key); err != nil {
		t.Fatal(err)
	}
	return key
}

func stillRecorder(t *testing.T, key []byte, url string, body []byte, asks *[]stillPlain) func(context.Context, string, map[string]any, any) error {
	return func(_ context.Context, _ string, input map[string]any, out any) error {
		var ask stillPlain
		nonce, err := openWith(key, input["sealed"].(string), []byte(stillRequestAAD), &ask)
		if err != nil {
			t.Fatalf("the recorder could not open core's request: %v", err)
		}
		*asks = append(*asks, ask)
		sum := sha256.Sum256(body)
		answer := map[string]any{"url": url, "expires_at": time.Now().Add(time.Hour), "built": true,
			"sha256": hex.EncodeToString(sum[:]), "bytes": len(body)}
		sealed, err := sealWith(key, bytes.Repeat([]byte{9}, sealNonceBytes), answer, append([]byte(stillAnswerAAD), nonce...))
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := json.Marshal(map[string]any{"v": 1, "sealed": sealed})
		return json.Unmarshal(raw, out)
	}
}

// stillActivities serves body as the recorders' JPEG and keeps what core stores in kept.
func stillActivities(t *testing.T, pool *pgxpool.Pool, served *[]byte, body []byte, asks *[]stillPlain, kept *[]string) *StillActivities {
	t.Helper()
	key, _ := PresignKey(strings.Repeat("k", MinPresignSecret))
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write(*served) }))
	t.Cleanup(server.Close)
	return &StillActivities{Pool: pool, Key: key, HTTP: server.Client(),
		execute: stillRecorder(t, key, server.URL+"/s.jpg?X-Amz-Signature=s", body, asks),
		put: func(_ context.Context, kind, mediaType string, data []byte) (blobstore.Committed, error) {
			sum := sha256.Sum256(data)
			sha := hex.EncodeToString(sum[:])
			*kept = append(*kept, kind+" "+mediaType+" "+string(data))
			return blobstore.Committed{Key: kind + "-" + sha, SHA256: sha, Size: int64(len(data))}, nil
		}}
}

func TestTheStillIsTheNewestSegmentsFrameKeptOnce(t *testing.T) {
	pool := seed(t)
	stillSegment(t, pool, "2026/12/14/093000.000000", 20*time.Second)
	newest := stillSegment(t, pool, "2026/12/14/093004.000000", 10*time.Second)
	body := []byte("\xff\xd8 a jpeg")
	served := body
	var asks []stillPlain
	var kept []string
	a := stillActivities(t, pool, &served, body, &asks, &kept)
	still, err := a.Keep(t.Context(), StillAsk{PrinterID: strings.ToUpper(h2c)})
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(body)
	sha := hex.EncodeToString(sum[:])
	want := sha256.Sum256([]byte(newest))
	if len(asks) != 1 || asks[0].Dir != "rec/camera/"+h2c+"/" || asks[0].Name != "2026/12/14/093004.000000" ||
		asks[0].StillID != hex.EncodeToString(want[:]) {
		t.Fatalf("%+v", asks)
	}
	if len(kept) != 1 || kept[0] != "camera_still image/jpeg "+string(body) {
		t.Fatal(kept)
	}
	if still.Name != "camera_still-"+sha || still.MediaType != "image/jpeg" {
		t.Fatalf("%+v", still)
	}
	var holders int
	if err := pool.QueryRow(t.Context(), `SELECT count(*) FROM blob_refs WHERE key = $1 AND holder_kind = 'camera_still'`,
		still.Name).Scan(&holders); err != nil || holders != 1 {
		t.Fatal(holders, err)
	}
	// The same segment's still is the one kept: the recorders are not asked again.
	again, err := a.Keep(t.Context(), StillAsk{PrinterID: h2c})
	if err != nil || again.Name != still.Name || len(asks) != 1 || len(kept) != 1 {
		t.Fatalf("%+v %v %d %d", again, err, len(asks), len(kept))
	}
	// The route reads it as the printer's still, and another printer has none.
	var got Still
	if code := send(t, pool, nil, http.MethodGet, "/api/v1/printers/"+h2c+"/camera/still", "", &got); code != 200 || got.Name != still.Name {
		t.Fatal(code, got)
	}
	if code := send(t, pool, nil, http.MethodGet, "/api/v1/printers/"+other+"/camera/still", "", nil); code != 404 {
		t.Fatal(code)
	}
}

func TestBytesThatAreNotTheRecordersStillAreNeverKept(t *testing.T) {
	pool := seed(t)
	stillSegment(t, pool, "2026/12/14/093000.000000", 5*time.Second)
	body := []byte("\xff\xd8 a jpeg")
	served := []byte("\xff\xd8 other bytes")
	var asks []stillPlain
	var kept []string
	a := stillActivities(t, pool, &served, body, &asks, &kept)
	if _, err := a.Keep(t.Context(), StillAsk{PrinterID: h2c}); err == nil || len(kept) != 0 {
		t.Fatalf("%v %v", err, kept)
	}
	var rows int
	if err := pool.QueryRow(t.Context(), `SELECT count(*) FROM camera_stills`).Scan(&rows); err != nil || rows != 0 {
		t.Fatal(rows, err)
	}
}

func TestAPrinterWithNoRecentFootageHasNoStill(t *testing.T) {
	pool := seed(t)
	// Footage that ended long ago is no picture of the printer now.
	stillSegment(t, pool, "2026/12/14/080000.000000", time.Hour)
	var asks []stillPlain
	var kept []string
	var served []byte
	a := stillActivities(t, pool, &served, nil, &asks, &kept)
	_, err := a.Keep(t.Context(), StillAsk{PrinterID: h2c})
	refusedAs(t, err, "no_footage")
	_, err = a.Keep(t.Context(), StillAsk{PrinterID: "../x"})
	refusedAs(t, err, "invalid_input")
	if len(asks) != 0 {
		t.Fatal(asks)
	}
}

func TestAPrintersOldStillsGoButItsNewestStays(t *testing.T) {
	pool := seed(t)
	body := []byte("\xff\xd8 a jpeg")
	served := body
	var asks []stillPlain
	var kept []string
	a := stillActivities(t, pool, &served, body, &asks, &kept)
	if _, err := pool.Exec(t.Context(), `INSERT INTO camera_stills (id, printer_id, segment_key, blob_key, media_type, sha256,
		bytes, taken_at, made_at) VALUES
		('5a000000-0000-4000-8000-000000000001', $1, 'old', 'camera_still-old', 'image/jpeg', $2, 1, now() - interval '3 days', now() - interval '3 days'),
		('5a000000-0000-4000-8000-000000000002', $3, 'theirs', 'camera_still-theirs', 'image/jpeg', $2, 1, now() - interval '3 days', now() - interval '3 days')`,
		h2c, strings.Repeat("a", 64), other); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(t.Context(), `INSERT INTO blob_refs (key, holder_kind, holder_id) VALUES
		('camera_still-old', 'camera_still', '5a000000-0000-4000-8000-000000000001'),
		('camera_still-theirs', 'camera_still', '5a000000-0000-4000-8000-000000000002')`); err != nil {
		t.Fatal(err)
	}
	stillSegment(t, pool, "2026/12/14/093000.000000", 5*time.Second)
	still, err := a.Keep(t.Context(), StillAsk{PrinterID: h2c})
	if err != nil {
		t.Fatal(err)
	}
	var left []string
	rows, err := pool.Query(t.Context(), `SELECT key FROM blob_refs WHERE holder_kind = 'camera_still' ORDER BY key`)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var k string
		_ = rows.Scan(&k)
		left = append(left, k)
	}
	if rows.Err() != nil {
		t.Fatal(rows.Err())
	}
	// The other printer's only still stays, though it is as old.
	if want := []string{still.Name, "camera_still-theirs"}; !reflect.DeepEqual(left, want) {
		t.Fatal(left, want)
	}
}

// fakeStills is a signer that also makes stills.
type fakeStills struct {
	fakeSigner
	err     error
	still   Still
	started []string
}

func (f *fakeStills) MakeStill(_ context.Context, printer string) (Still, error) {
	f.started = append(f.started, printer)
	return f.still, f.err
}

func (f *fakeStills) StartStill(_ context.Context, printer string) error {
	f.started = append(f.started, printer)
	return f.err
}

func TestTheStillRouteAnswersWhatTheRecordersDid(t *testing.T) {
	pool := seed(t)
	path := "/api/v1/printers/" + h2c + "/camera/still"
	var problem map[string]any
	if code := send(t, pool, &fakeSigner{}, http.MethodPost, path, "", &problem); code != 503 || problem["reason"] != "still_not_configured" {
		t.Fatal(code, problem)
	}
	made := Still{Name: "camera_still-" + strings.Repeat("b", 64), MediaType: "image/jpeg", TakenAt: time.Now().UTC()}
	stills := &fakeStills{still: made}
	var got Still
	if code := send(t, pool, stills, http.MethodPost, path, "", &got); code != 200 || got.Name != made.Name {
		t.Fatal(code, got)
	}
	stills.err = ErrStillPending
	if code := send(t, pool, stills, http.MethodPost, path, "", nil); code != 202 {
		t.Fatal(code)
	}
	stills.err = temporal.NewNonRetryableApplicationError("none", "no_footage", nil)
	if code := send(t, pool, stills, http.MethodPost, path, "", &problem); code != 409 || problem["reason"] != "no_footage" {
		t.Fatal(code, problem)
	}
	stills.err = errors.New("the recorders are away")
	if code := send(t, pool, stills, http.MethodPost, path, "", &problem); code != 503 || problem["reason"] != "still_failed" {
		t.Fatal(code, problem)
	}
	if code := send(t, pool, stills, http.MethodPost, "/api/v1/printers/x/camera/still", "", nil); code != 422 {
		t.Fatal(code)
	}
}

type openedStill struct{ io.Reader }

func (openedStill) Close() error { return nil }

func TestAStillsBytesAreServedOnlyForItsPrinter(t *testing.T) {
	pool := seed(t)
	name := "camera_still-" + strings.Repeat("c", 64)
	if _, err := pool.Exec(t.Context(), `INSERT INTO camera_stills (printer_id, segment_key, blob_key, media_type, sha256,
		bytes, taken_at) VALUES ($1, 's', $2, 'image/jpeg', $3, 4, now())`, h2c, name, strings.Repeat("c", 64)); err != nil {
		t.Fatal(err)
	}
	opened := 0
	open := func(_ context.Context, key string) (io.ReadCloser, blobstore.Ref, error) {
		opened++
		if key != name {
			return nil, blobstore.Ref{}, blobstore.ErrBlobNotFound
		}
		return openedStill{strings.NewReader("\xff\xd8ok")}, blobstore.Ref{Kind: StillKind}, nil
	}
	req := func(printer, still string) (any, error) {
		r := httptest.NewRequest(http.MethodGet, "/x", nil)
		r.SetPathValue("printer_id", printer)
		r.SetPathValue("name", still)
		return stillFile(r, pool, open)
	}
	got, err := req(h2c, name)
	if err != nil {
		t.Fatal(err)
	}
	reply := got.(*crud.Reply)
	if string(reply.Body) != "\xff\xd8ok" || reply.MediaType != "image/jpeg" || reply.Headers["X-Content-Type-Options"] != "nosniff" {
		t.Fatalf("%+v", reply)
	}
	// Another printer's name, or a blob no still names, is not served, and the store is not read.
	if _, err := req(other, name); err == nil {
		t.Fatal("another printer's still was served")
	}
	if _, err := req(h2c, "scan_image-"+strings.Repeat("c", 64)); err == nil {
		t.Fatal("a blob no still names was served")
	}
	if opened != 1 {
		t.Fatal(opened)
	}
}

func TestATaskThatOpensWithACameraAsksForItsPrintersStill(t *testing.T) {
	pool := seed(t)
	ctx := t.Context()
	context := `[{"camera": {"printer": "` + strings.ToUpper(h2c) + `", "start": "still"}}, {"text": "x"},
		{"camera": {"printer": "` + h2c + `"}}, {"camera": {"printer": "not a printer"}}]`
	if _, err := pool.Exec(ctx, `INSERT INTO workflow_definitions (id, name, version, created_by) VALUES ('d1', 'f', 1, '{}');
		INSERT INTO workflow_runs (id, definition_id, version, name, status, workflow_id, workflow_run_id, started_by)
		VALUES ('r1', 'd1', 1, 'f', 'running', 'r1', 'r1', '{}')`); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO tasks (id, run_id, title, schema, context, state, notify)
		VALUES ('k-cam', 'r1', 't', '{}'::jsonb, $1::jsonb, 'open', true),
		('k-done', 'r1', 't', '{}'::jsonb, $1::jsonb, 'answered', true)`, context); err != nil {
		t.Fatal(err)
	}
	stills := &fakeStills{}
	askTaskStills(ctx, pool, stills, "k-cam")
	askTaskStills(ctx, pool, stills, "k-done")
	askTaskStills(ctx, pool, stills, "k-none")
	if !reflect.DeepEqual(stills.started, []string{h2c}) {
		t.Fatal(stills.started)
	}
}

// subscribed hands the watch's subscriber to the test once it is open.
type subscribed struct {
	hub  *bus.Hub
	subs chan *bus.Sub
}

func (s subscribed) Subscribe(o bus.Options) (*bus.Sub, error) {
	sub, err := s.hub.Subscribe(o)
	if err == nil {
		s.subs <- sub
	}
	return sub, err
}

// The watch ends when its context does, and forgets its subscriber (#10648).
func TestTheTaskStillsWatchEndsWithItsContext(t *testing.T) {
	pool := seed(t)
	hub := bus.NewHub(pool, nil)
	t.Cleanup(hub.Close)
	waiter := subscribed{hub: hub, subs: make(chan *bus.Sub, 1)}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() {
		defer close(done)
		WatchTaskStills(ctx, waiter, pool, &fakeStills{})
	}()
	var sub *bus.Sub
	select {
	case sub = <-waiter.subs:
	case <-done:
		t.Fatal("the watch ended before it was cancelled")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("the watch did not end with its context")
	}
	// The hub's close tells only the subscribers it still has to end.
	hub.Close()
	if it, ok := sub.Next(context.Background(), 50*time.Millisecond); ok {
		t.Fatalf("the watch's subscriber was still open: %+v", it)
	}
}

// stillKeys is a KEK for the signed still links (#10852).
var stillKeys = &seal.Keys{Current: seal.NewKEK(bytes.Repeat([]byte{9}, 32))}

// signedQuery is the expires and signature of the printer's still name's signed URL at now.
func signedQuery(t *testing.T, printer, name string, now time.Time) url.Values {
	t.Helper()
	u, err := url.Parse(stillurl.Sign(stillKeys, printer, name, now))
	if err != nil {
		t.Fatal(err)
	}
	return u.Query()
}

func TestASignedStillLinkServesOnlyTheStillItNames(t *testing.T) {
	pool := seed(t)
	name := "camera_still-" + strings.Repeat("d", 64)
	if _, err := pool.Exec(t.Context(), `INSERT INTO camera_stills (printer_id, segment_key, blob_key, media_type, sha256,
		bytes, taken_at) VALUES ($1, 's', $2, 'image/jpeg', $3, 4, now())`, h2c, name, strings.Repeat("d", 64)); err != nil {
		t.Fatal(err)
	}
	opened := 0
	open := func(_ context.Context, key string) (io.ReadCloser, blobstore.Ref, error) {
		opened++
		return openedStill{strings.NewReader("\xff\xd8ok")}, blobstore.Ref{Kind: StillKind}, nil
	}
	now := time.Now()
	req := func(printer, still string, query url.Values, keys *seal.Keys, at time.Time) (any, error) {
		r := httptest.NewRequest(http.MethodGet, "/x?"+query.Encode(), nil)
		r.SetPathValue("printer_id", printer)
		r.SetPathValue("name", still)
		return signedStillFile(r, pool, keys, open, at)
	}
	good := signedQuery(t, h2c, name, now)
	got, err := req(strings.ToUpper(h2c), name, good, stillKeys, now)
	if err != nil {
		t.Fatal(err)
	}
	if reply := got.(*crud.Reply); string(reply.Body) != "\xff\xd8ok" || reply.MediaType != "image/jpeg" {
		t.Fatalf("%+v", reply)
	}
	tampered := url.Values{"expires": good["expires"], "signature": {strings.Repeat("0", 64)}}
	refused := map[string]func() (any, error){
		"expired":         func() (any, error) { return req(h2c, name, good, stillKeys, now.Add(stillurl.Life)) },
		"another printer": func() (any, error) { return req(other, name, good, stillKeys, now) },
		"another still":   func() (any, error) { return req(h2c, "camera_still-"+strings.Repeat("e", 64), good, stillKeys, now) },
		"another key": func() (any, error) {
			return req(h2c, name, good, &seal.Keys{Current: seal.NewKEK(bytes.Repeat([]byte{1}, 32))}, now)
		},
		"a wrong signature": func() (any, error) { return req(h2c, name, tampered, stillKeys, now) },
		"no signature":      func() (any, error) { return req(h2c, name, url.Values{}, stillKeys, now) },
	}
	for why, call := range refused {
		var problem *httpx.Problem
		if _, err := call(); !errors.As(err, &problem) || problem.Status != http.StatusForbidden || reasonOf(problem) != "still_link_refused" {
			t.Errorf("%s: %v", why, err)
		}
	}
	if opened != 1 {
		t.Fatalf("the store was read %d times", opened)
	}
	// A link signed for a name no still of the printer's has is 404, and reads no store.
	ghost := "camera_still-" + strings.Repeat("f", 64)
	if _, err := req(h2c, ghost, signedQuery(t, h2c, ghost, now), stillKeys, now); err == nil || opened != 1 {
		t.Fatal(err, opened)
	}
	var problem *httpx.Problem
	if _, err := req(h2c, name, good, nil, now); !errors.As(err, &problem) || problem.Status != 503 {
		t.Fatal(err)
	}
}

// Behind the gate in enforce, the signed link needs no session; the still's own route does.
func TestASignedStillLinkNeedsNoSession(t *testing.T) {
	pool := seed(t)
	name := "camera_still-" + strings.Repeat("d", 64)
	gate := auth.NewGate(&auth.Resolver{Pool: pool}, auth.Enforce, nil)
	mux := http.NewServeMux()
	for _, route := range Public(pool, stillKeys, nil)[Area] {
		mux.Handle(route.Pattern, gate.Wrap(route.Route, route.Handler))
	}
	get := func(path string) (int, string) {
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		var problem struct{ Reason string }
		_ = json.Unmarshal(rec.Body.Bytes(), &problem)
		return rec.Code, problem.Reason
	}
	plain := "/api/v1/printers/" + h2c + "/camera/stills/" + name
	if code, reason := get(plain); code != http.StatusUnauthorized || reason != auth.SignedOut {
		t.Fatal(code, reason)
	}
	// Past the gate: no still of that name, so 404, never 401.
	if code, reason := get(stillurl.Sign(stillKeys, h2c, name, time.Now())); code != http.StatusNotFound || reason != "still_not_found" {
		t.Fatal(code, reason)
	}
	if code, reason := get(plain + "/signed?expires=1&signature=" + strings.Repeat("0", 64)); code != http.StatusForbidden ||
		reason != "still_link_refused" {
		t.Fatal(code, reason)
	}
}

func TestATasksStillIsTheOneItsPushCarriesWithItsLink(t *testing.T) {
	pool := seed(t)
	ctx := t.Context()
	if _, err := pool.Exec(ctx, `INSERT INTO workflow_definitions (id, name, version, created_by) VALUES ('d1', 'f', 1, '{}');
		INSERT INTO workflow_runs (id, definition_id, version, name, status, workflow_id, workflow_run_id, started_by)
		VALUES ('r1', 'd1', 1, 'f', 'running', 'r1', 'r1', '{}')`); err != nil {
		t.Fatal(err)
	}
	newer, older := "camera_still-"+strings.Repeat("1", 64), "camera_still-"+strings.Repeat("2", 64)
	if _, err := pool.Exec(ctx, `INSERT INTO camera_stills (printer_id, segment_key, blob_key, media_type, sha256, bytes, taken_at, made_at) VALUES
		($1, 'new', $2, 'image/jpeg', $4, 4, now(), now()),
		($1, 'old', $3, 'image/jpeg', $4, 4, now() - interval '1 hour', now() - interval '1 hour')`,
		h2c, newer, older, strings.Repeat("a", 64)); err != nil {
		t.Fatal(err)
	}
	camera := `[{"text": "look"}, {"camera": {"printer": "` + strings.ToUpper(h2c) + `"}}, {"camera": {"printer": "` + other + `"}}]`
	if _, err := pool.Exec(ctx, `INSERT INTO tasks (id, run_id, title, schema, context, state, notify, created_at) VALUES
		('k-shot', 'r1', 't', '{}', $1::jsonb, 'open', true, now() - interval '10 seconds'),
		('k-plain', 'r1', 't', '{}', '[]', 'open', true, now()),
		('k-other', 'r1', 't', '{}', $2::jsonb, 'open', true, now())`,
		camera, `[{"camera": {"printer": "`+other+`"}}]`); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	read := func(task string, keys *seal.Keys) (any, error) {
		r := httptest.NewRequest(http.MethodGet, "/x", nil)
		r.SetPathValue("task_id", task)
		return taskStill(r, pool, keys, now)
	}
	got, err := read("k-shot", stillKeys)
	if err != nil {
		t.Fatal(err)
	}
	still := got.(TaskStill)
	if still.PrinterID != h2c || still.Name != newer || still.MediaType != "image/jpeg" ||
		still.URL != stillurl.Sign(stillKeys, h2c, newer, now) {
		t.Fatalf("%+v", still)
	}
	if got, _ := read("k-shot", nil); got.(TaskStill).URL != "" {
		t.Fatal("a core with no KEK signed a link")
	}
	for _, task := range []string{"k-plain", "k-other", "k-none"} {
		var problem *httpx.Problem
		if _, err := read(task, stillKeys); !errors.As(err, &problem) || problem.Status != 404 || reasonOf(problem) != "no_still" {
			t.Errorf("%s: %v", task, err)
		}
	}
}

// reasonOf is a problem's reason extension.
func reasonOf(p *httpx.Problem) string {
	for _, f := range p.Extensions {
		if f.Key == "reason" {
			s, _ := f.Value.(string)
			return s
		}
	}
	return ""
}

type brokenStill struct{}

func (brokenStill) Read([]byte) (int, error) { return 0, errors.New("the store closed the connection") }
func (brokenStill) Close() error             { return nil }

// A still the store cannot give whole is refused, never served cut short with a header that has
// a browser keep it for a day.
func TestAStillTheStoreCannotGiveIsRefused(t *testing.T) {
	pool := seed(t)
	name := "camera_still-" + strings.Repeat("d", 64)
	if _, err := pool.Exec(t.Context(), `INSERT INTO camera_stills (printer_id, segment_key, blob_key, media_type, sha256,
		bytes, taken_at) VALUES ($1, 's', $2, 'image/jpeg', $3, 4, now())`, h2c, name, strings.Repeat("d", 64)); err != nil {
		t.Fatal(err)
	}
	still := blobstore.Ref{Kind: StillKind}
	for what, c := range map[string]struct {
		stream io.ReadCloser
		ref    blobstore.Ref
		err    error
		status int
		reason string
	}{
		"the blob is gone":         {nil, blobstore.Ref{}, blobstore.ErrBlobNotFound, http.StatusNotFound, "still_not_found"},
		"the store is not S3":      {nil, blobstore.Ref{}, blobstore.ErrNotConfigured, http.StatusServiceUnavailable, "not_configured"},
		"a blob of another kind":   {openedStill{strings.NewReader("secret")}, blobstore.Ref{Kind: "scan_image"}, nil, http.StatusNotFound, "still_not_found"},
		"the read breaks":          {brokenStill{}, still, nil, http.StatusServiceUnavailable, "store_unavailable"},
		"the file is past a still": {openedStill{io.LimitReader(zeros{}, maxStillBytes+1)}, still, nil, http.StatusServiceUnavailable, "store_unavailable"},
	} {
		got, err := serveStill(t.Context(), pool, func(context.Context, string) (io.ReadCloser, blobstore.Ref, error) {
			return c.stream, c.ref, c.err
		}, h2c, name)
		var problem *httpx.Problem
		if got != nil || !errors.As(err, &problem) || problem.Status != c.status || reasonOf(problem) != c.reason {
			t.Errorf("%s: %v %v", what, got, err)
		}
	}
}

type zeros struct{}

func (zeros) Read(p []byte) (int, error) { return len(p), nil }

// The bytes behind the recorder's URL are read only from an answer of 200: the bucket's error
// page is no still, and the attempt fails so that its retry asks for a fresh URL.
func TestABucketsRefusalIsNoStill(t *testing.T) {
	pool := seed(t)
	stillSegment(t, pool, "2026/12/14/093004.000000", 10*time.Second)
	body := []byte("<Error><Code>AccessDenied</Code></Error>")
	key, _ := PresignKey(strings.Repeat("k", MinPresignSecret))
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write(body)
	}))
	t.Cleanup(server.Close)
	var asks []stillPlain
	a := &StillActivities{Pool: pool, Key: key, HTTP: server.Client(),
		// The recorder's answer names these very bytes, so only the status tells.
		execute: stillRecorder(t, key, server.URL+"/s.jpg?X-Amz-Signature=s", body, &asks),
		put: func(context.Context, string, string, []byte) (blobstore.Committed, error) {
			t.Error("the bucket's error page was kept")
			return blobstore.Committed{}, nil
		}}
	_, err := a.Keep(t.Context(), StillAsk{PrinterID: h2c})
	if err == nil || strings.Contains(err.Error(), "X-Amz-Signature") {
		t.Fatalf("%v", err)
	}
	var n int
	if err := pool.QueryRow(t.Context(), `SELECT count(*) FROM camera_stills`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("%d stills, %v", n, err)
	}
}
