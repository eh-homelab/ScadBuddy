package notify

import (
	"context"
	"net/http"
	"net/url"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/stillurl"
	"github.com/eh-homelab/ScadBuddy/tools/go/pgkit/seal"
)

func TestTheWaitingGrantsAreListedByID(t *testing.T) {
	a := held(t)
	a.sql(`INSERT INTO workflow_definitions (id, name, version, created_by) VALUES ('d1', 'f', 1, '{}')`)
	for _, run := range []struct{ id, status string }{{"r1", "running"}, {"r2", "succeeded"}, {"r3", "running"}} {
		a.sql(`INSERT INTO workflow_runs (id, definition_id, version, name, status, workflow_id,
			workflow_run_id, started_by) VALUES ($1, 'd1', 1, 'f', $2, $1, $1, '{}')`, run.id, run.status)
	}
	grant := func(id, run, status, age string) {
		a.sql(`INSERT INTO flow_grants (id, run_id, status, spec, requested_by, created_at)
			VALUES ($1, $2, $3, '{}', '{}', now() - $4::interval)`, id, run, status, age)
	}
	grant("g-new", "r1", "requested", "1 minute")
	grant("g-ended", "r2", "requested", "1 minute")
	grant("g-old", "r3", "requested", "25 hours")
	a.sql(`INSERT INTO flow_triggers (id, name, definition_id, kind, schedule, created_by)
		VALUES ('t1', 'tr', 'd1', 'schedule', '{}', '{}'), ('t2', 'tr2', 'd1', 'schedule', '{}', '{}')`)
	// Its id carries the floored epoch second of a time with a fraction.
	asked := time.Now().UTC().Add(-time.Hour).Truncate(time.Second).Add(750 * time.Millisecond)
	a.sql(`INSERT INTO flow_trigger_grants (id, trigger_id, status, spec, requested_by, requested_at)
		VALUES ('sg1', 't1', 'requested', '{}', '{}', $1),
		('sg2', 't2', 'approved', '{}', '{}', now())`, asked)
	out := a.ok("GET", "/push/waiting", nil)
	got := out["requests"].([]any)
	if len(got) != 2 {
		t.Fatalf("requests %v", got)
	}
	first, second := got[0].(map[string]any), got[1].(map[string]any)
	if first["id"] != "run-grant:g-new" || first["reason"] != "grant" {
		t.Fatalf("first %v", first)
	}
	want := "trigger-grant:sg1:" + strconv.FormatInt(asked.Unix(), 10)
	if second["id"] != want || second["since"] != asked.Format("2006-01-02T15:04:05.000000Z") {
		t.Fatalf("second %v, want %s", second, want)
	}
	if res := a.do("GET", "/push/waiting", nil); res.status != http.StatusOK {
		t.Fatal(res.raw)
	}
}

func TestOpenNotifyTasksAreListed(t *testing.T) {
	a := held(t)
	a.sql(`INSERT INTO workflow_definitions (id, name, version, created_by) VALUES ('d1', 'f', 1, '{}')`)
	a.sql(`INSERT INTO workflow_runs (id, definition_id, version, name, status, workflow_id,
		workflow_run_id, started_by) VALUES ('r1', 'd1', 1, 'f', 'running', 'r1', 'r1', '{}')`)
	confirm := `{"type":"object","properties":{"cleared":{"type":"boolean","title":"Plate is clear","x-sb-widget":"confirm"}}}`
	two := `{"type":"object","properties":{"a":{"type":"boolean","x-sb-widget":"confirm"},"b":{"type":"string"}}}`
	task := func(id, schema, state string, notify bool, age string) {
		a.sql(`INSERT INTO tasks (id, run_id, title, schema, state, notify, created_at)
			VALUES ($1, 'r1', 't', $2::jsonb, $3, $4, now() - $5::interval)`, id, schema, state, notify, age)
	}
	task("k-confirm", confirm, "open", true, "1 minute")
	task("k-two", two, "open", true, "2 minutes")
	task("k-quiet", confirm, "open", false, "1 minute")
	task("k-done", confirm, "answered", true, "1 minute")
	task("k-ended", confirm, "ended", true, "1 minute")
	task("k-old", confirm, "open", true, "25 hours")
	// A pending_input task has no run: left out, so its NULL run_id cannot fail the read.
	a.sql(`INSERT INTO tasks (id, run_id, source, source_id, title, schema, state, notify)
		VALUES ('k-pending', NULL, 'pending_input', 'approval:x', 't', $1::jsonb, 'open', true)`, confirm)
	got := a.ok("GET", "/push/waiting", nil)["requests"].([]any)
	if len(got) != 2 {
		t.Fatalf("requests %v", got)
	}
	first, second := got[0].(map[string]any), got[1].(map[string]any)
	if first["id"] != "task:k-confirm" || first["reason"] != "task" || first["task_id"] != "k-confirm" ||
		first["run_id"] != "r1" || first["confirm_field"] != "cleared" || first["confirm_label"] != "Plate is clear" {
		t.Fatalf("first %v", first)
	}
	if _, has := second["confirm_field"]; second["id"] != "task:k-two" || has {
		t.Fatalf("second %v", second)
	}
}

func TestAnOpenTaskWithACameraCarriesItsPrintersStill(t *testing.T) {
	a := held(t)
	shot := "11111111-1111-4111-8111-111111111111"
	waits := "22222222-2222-4222-8222-222222222222"
	dark := "33333333-3333-4333-8333-333333333333"
	a.sql(`INSERT INTO workflow_definitions (id, name, version, created_by) VALUES ('d1', 'f', 1, '{}')`)
	a.sql(`INSERT INTO workflow_runs (id, definition_id, version, name, status, workflow_id,
		workflow_run_id, started_by) VALUES ('r1', 'd1', 1, 'f', 'running', 'r1', 'r1', '{}')`)
	for _, id := range []string{shot, waits, dark} {
		a.sql(`INSERT INTO printers (id, serial, name) VALUES ($1::uuid, $2, 'P')`, id, "S-"+id[:4])
	}
	// The first printer has a still made after its task opened, and an older one; the second
	// records but has no still yet; the third records nothing.
	blob := "camera_still-" + strings.Repeat("a", 64)
	a.sql(`INSERT INTO camera_stills (printer_id, segment_key, blob_key, media_type, sha256, bytes, taken_at, made_at) VALUES
		($1::uuid, 'new', $2, 'image/jpeg', $3, 4, now(), now()),
		($1::uuid, 'old', 'camera_still-old', 'image/jpeg', $3, 4, now() - interval '1 hour', now() - interval '1 hour')`,
		shot, blob, strings.Repeat("a", 64))
	a.sql(`INSERT INTO camera_segments (printer_id, started_at, duration_ms, object_key, bytes, init_bytes, init_sha256, recorder)
		VALUES ($1::uuid, now() - interval '5 seconds', 4000, 'camera/x.mp4', 1, 1, 'a', 'r')`, waits)
	camera := func(printer string) string {
		return `[{"text": "look"}, {"camera": {"printer": "` + strings.ToUpper(printer) + `", "start": "still"}}]`
	}
	task := func(id, context, age string) {
		a.sql(`INSERT INTO tasks (id, run_id, title, schema, context, state, notify, created_at)
			VALUES ($1, 'r1', 't', '{"type":"object"}', $2::jsonb, 'open', true, now() - $3::interval)`, id, context, age)
	}
	task("k-shot", camera(shot), "10 seconds")
	task("k-waits", camera(waits), "20 seconds")
	task("k-dark", camera(dark), "30 seconds")
	task("k-late", camera(waits), "3 minutes")
	task("k-plain", "[]", "4 minutes")
	got := a.ok("GET", "/push/waiting", nil)["requests"].([]any)
	ids := []string{}
	stills := map[string]any{}
	for _, r := range got {
		row := r.(map[string]any)
		ids = append(ids, row["id"].(string))
		stills[row["id"].(string)] = row["still"]
	}
	// A task whose printer records waits for its still, for stillWait at most.
	if want := []string{"task:k-shot", "task:k-dark", "task:k-late", "task:k-plain"}; !reflect.DeepEqual(ids, want) {
		t.Fatal(ids)
	}
	got0 := stills["task:k-shot"].(map[string]any)
	link, _ := got0["url"].(string)
	delete(got0, "url")
	want := map[string]any{"printer_id": shot, "name": blob, "mediaType": "image/jpeg"}
	if !reflect.DeepEqual(got0, want) {
		t.Fatal(got0)
	}
	// #10852: the still's signed URL, which loads it with no session.
	u, err := url.Parse(link)
	if err != nil || u.Path != stillurl.Path(shot, blob) {
		t.Fatal(link, err)
	}
	if err := stillurl.Check(&seal.Keys{Current: kek}, shot, blob, u.Query().Get("expires"), u.Query().Get("signature"),
		time.Now()); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"task:k-dark", "task:k-late", "task:k-plain"} {
		if stills[id] != nil {
			t.Fatal(id, stills[id])
		}
	}
}

// startedStills records the printers the waiting read asks a still of.
type startedStills struct {
	mu       sync.Mutex
	printers []string
}

func (s *startedStills) StartStill(_ context.Context, printer string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.printers = append(s.printers, printer)
	return nil
}

// wait returns the printers asked for once there are n of them, since the read asks after
// it answers.
func (s *startedStills) wait(t *testing.T, n int) []string {
	t.Helper()
	for end := time.Now().Add(askTimeout * 2); time.Now().Before(end); time.Sleep(10 * time.Millisecond) {
		s.mu.Lock()
		got := slices.Clone(s.printers)
		s.mu.Unlock()
		if len(got) >= n {
			return got
		}
	}
	t.Fatalf("fewer than %d stills asked for", n)
	return nil
}

// #10852: a task held back for its still asks for one, so a task whose open event core missed
// still gets its still before its push; a task with its still, or whose printer records
// nothing, asks for none.
func TestATaskHeldForItsStillAsksForOne(t *testing.T) {
	stills := &startedStills{}
	a := newAPIWith(t, &seal.Keys{Current: kek}, stills)
	shot := "11111111-1111-4111-8111-111111111111"
	waits := "22222222-2222-4222-8222-222222222222"
	dark := "33333333-3333-4333-8333-333333333333"
	a.sql(`INSERT INTO workflow_definitions (id, name, version, created_by) VALUES ('d1', 'f', 1, '{}')`)
	a.sql(`INSERT INTO workflow_runs (id, definition_id, version, name, status, workflow_id,
		workflow_run_id, started_by) VALUES ('r1', 'd1', 1, 'f', 'running', 'r1', 'r1', '{}')`)
	for _, id := range []string{shot, waits, dark} {
		a.sql(`INSERT INTO printers (id, serial, name) VALUES ($1::uuid, $2, 'P')`, id, "S-"+id[:4])
	}
	a.sql(`INSERT INTO camera_stills (printer_id, segment_key, blob_key, media_type, sha256, bytes, taken_at, made_at)
		VALUES ($1::uuid, 'new', $2, 'image/jpeg', $3, 4, now(), now())`,
		shot, "camera_still-"+strings.Repeat("a", 64), strings.Repeat("a", 64))
	for _, printer := range []string{shot, waits} {
		a.sql(`INSERT INTO camera_segments (printer_id, started_at, duration_ms, object_key, bytes, init_bytes, init_sha256, recorder)
			VALUES ($1::uuid, now() - interval '5 seconds', 4000, $2, 1, 1, 'a', 'r')`, printer, "camera/"+printer+".mp4")
	}
	task := func(id, printer string) {
		a.sql(`INSERT INTO tasks (id, run_id, title, schema, context, state, notify)
			VALUES ($1, 'r1', 't', '{"type":"object"}', $2::jsonb, 'open', true)`,
			id, `[{"camera": {"printer": "`+printer+`"}}]`)
	}
	task("k-shot", shot)
	task("k-waits", waits)
	task("k-waits-too", waits)
	task("k-dark", dark)
	got := a.ok("GET", "/push/waiting", nil)["requests"].([]any)
	if len(got) != 2 {
		t.Fatal(got)
	}
	if asked := stills.wait(t, 1); !reflect.DeepEqual(asked, []string{waits}) {
		t.Fatal(asked)
	}
}

// A task held for its still does not take a place on the page: with a full page of tasks
// that are not held, each of them is listed, and the held task is still asked for.
func TestAHeldTaskPushesNoTaskOffThePage(t *testing.T) {
	stills := &startedStills{}
	a := newAPIWith(t, &seal.Keys{Current: kek}, stills)
	waits := "22222222-2222-4222-8222-222222222222"
	a.sql(`INSERT INTO workflow_definitions (id, name, version, created_by) VALUES ('d1', 'f', 1, '{}')`)
	a.sql(`INSERT INTO workflow_runs (id, definition_id, version, name, status, workflow_id,
		workflow_run_id, started_by) VALUES ('r1', 'd1', 1, 'f', 'running', 'r1', 'r1', '{}')`)
	a.sql(`INSERT INTO printers (id, serial, name) VALUES ($1::uuid, 'S-2222', 'P')`, waits)
	a.sql(`INSERT INTO camera_segments (printer_id, started_at, duration_ms, object_key, bytes, init_bytes, init_sha256, recorder)
		VALUES ($1::uuid, now() - interval '5 seconds', 4000, 'camera/x.mp4', 1, 1, 'a', 'r')`, waits)
	a.sql(`INSERT INTO tasks (id, run_id, title, schema, state, notify, created_at)
		SELECT 'k-' || n, 'r1', 't', '{"type":"object"}', 'open', true, now() - n * interval '1 minute'
		FROM generate_series(1, $1::int) n`, grantRequestsMax)
	a.sql(`INSERT INTO tasks (id, run_id, title, schema, context, state, notify)
		VALUES ('k-held', 'r1', 't', '{"type":"object"}', $1::jsonb, 'open', true)`,
		`[{"camera": {"printer": "`+waits+`"}}]`)
	got := a.ok("GET", "/push/waiting", nil)["requests"].([]any)
	if len(got) != grantRequestsMax {
		t.Fatal(len(got))
	}
	if last := got[len(got)-1].(map[string]any)["id"]; last != "task:k-"+strconv.Itoa(grantRequestsMax) {
		t.Fatal(last)
	}
	if asked := stills.wait(t, 1); !reflect.DeepEqual(asked, []string{waits}) {
		t.Fatal(asked)
	}
}

// blockedStills holds each ask until release closes or the ask's context ends.
type blockedStills struct {
	startedStills
	release chan struct{}
}

func (s *blockedStills) StartStill(ctx context.Context, printer string) error {
	select {
	case <-s.release:
	case <-ctx.Done():
	}
	return s.startedStills.StartStill(ctx, printer)
}

// A slow ask for a still does not hold back the waiting read's answer.
func TestASlowAskForAStillDoesNotDelayTheRead(t *testing.T) {
	stills := &blockedStills{release: make(chan struct{})}
	a := newAPIWith(t, &seal.Keys{Current: kek}, stills)
	waits := "22222222-2222-4222-8222-222222222222"
	a.sql(`INSERT INTO workflow_definitions (id, name, version, created_by) VALUES ('d1', 'f', 1, '{}')`)
	a.sql(`INSERT INTO workflow_runs (id, definition_id, version, name, status, workflow_id,
		workflow_run_id, started_by) VALUES ('r1', 'd1', 1, 'f', 'running', 'r1', 'r1', '{}')`)
	a.sql(`INSERT INTO printers (id, serial, name) VALUES ($1::uuid, 'S-2222', 'P')`, waits)
	a.sql(`INSERT INTO camera_segments (printer_id, started_at, duration_ms, object_key, bytes, init_bytes, init_sha256, recorder)
		VALUES ($1::uuid, now() - interval '5 seconds', 4000, 'camera/x.mp4', 1, 1, 'a', 'r')`, waits)
	a.sql(`INSERT INTO tasks (id, run_id, title, schema, context, state, notify)
		VALUES ('k-held', 'r1', 't', '{"type":"object"}', $1::jsonb, 'open', true)`,
		`[{"camera": {"printer": "`+waits+`"}}]`)
	start := time.Now()
	a.ok("GET", "/push/waiting", nil)
	if took := time.Since(start); took >= askTimeout/2 {
		t.Fatalf("the read took %v", took)
	}
	close(stills.release)
	if asked := stills.wait(t, 1); !reflect.DeepEqual(asked, []string{waits}) {
		t.Fatal(asked)
	}
}
