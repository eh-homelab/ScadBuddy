package devices

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/labelprint"
)

// fakeLabels is a LabelPrinter that keeps what it was sent.
type fakeLabels struct {
	check, print error
	docs         []string
	// attempts are the prints', and failures the causes recorded before a print.
	attempts []*labelprint.Attempt
	failures []string
	// started is told of each print, and a print waits for hold to close; both may be nil.
	started chan struct{}
	hold    chan struct{}
}

func (f *fakeLabels) CheckSaved(context.Context) error { return f.check }

func (f *fakeLabels) RecordFailure(_ context.Context, a *labelprint.Attempt, cause error) {
	f.attempts = append(f.attempts, a)
	f.failures = append(f.failures, cause.Error())
}

func (f *fakeLabels) PrintSaved(_ context.Context, doc []byte, a *labelprint.Attempt) (labelprint.Sent, error) {
	f.attempts = append(f.attempts, a)
	f.docs = append(f.docs, string(doc))
	if f.started != nil {
		select {
		case f.started <- struct{}{}:
		default:
		}
	}
	if f.hold != nil {
		<-f.hold
	}
	if f.print != nil {
		return labelprint.Sent{}, f.print
	}
	return labelprint.Sent{Job: labelprint.Job{Queue: "Zebra", ID: 7, State: "processing"}, QueueName: "Zebra 2x1"}, nil
}

const labelsPDF = "%PDF-1.7 labels"

// labelsTask is task t1 whose context's second item prints the given entries, and a spool
// and a place with their codes.
func (h *harness) labelsTask(entries func(spool string, spoolN int, place string, placeN int) string) (spool, place string) {
	h.t.Helper()
	h.task("t1", "", "", "open", 10, "")
	var spoolN, placeN int
	ctx := context.Background()
	if err := h.pool.QueryRow(ctx, `INSERT INTO filament_spools (material_id)
		SELECT id FROM filament_materials LIMIT 1 RETURNING id::text, number`).Scan(&spool, &spoolN); err != nil {
		h.t.Fatal(err)
	}
	if err := h.pool.QueryRow(ctx, `INSERT INTO filament_locations (name, kind_id)
		SELECT 'Shelf', id FROM filament_location_kinds ORDER BY name LIMIT 1 RETURNING id::text, number`).
		Scan(&place, &placeN); err != nil {
		h.t.Fatal(err)
	}
	h.sql(`UPDATE tasks SET context = $1::json WHERE id = 't1'`,
		`[{"text":"Put it away"},{"print_labels":`+entries(spool, spoolN, place, placeN)+`}]`)
	return spool, place
}

func TestTaskLabelsPrintsTheBlocksLabels(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	spool, place := h.labelsTask(func(_ string, s int, p string, _ int) string {
		return fmt.Sprintf(`["spool:S-%d","location:%s"]`, s, p)
	})
	labels := &fakeLabels{}
	h.store.Labels = labels
	py := h.python(200, labelsPDF)
	py.mediaType = "application/pdf"
	got := h.send("POST", "/api/v1/devices/task-labels?id=t1&block=1", d.token, "", nil)
	expectStatus(t, got, 202)
	expect(t, got.body["queue"], any("Zebra"))
	expect(t, got.body["queue_name"], any("Zebra 2x1"))
	expect(t, got.body["job_id"], any(7.0))
	expect(t, got.body["labels"], any(2.0))
	if len(py.requests) != 1 || len(labels.docs) != 1 || labels.docs[0] != labelsPDF {
		t.Fatalf("%d renders, docs %q", len(py.requests), labels.docs)
	}
	req := py.requests[0]
	expect(t, req.Method, "POST")
	expect(t, req.URL.Path, "/api/v1/filament/labels")
	var body map[string]any
	if err := json.Unmarshal([]byte(py.bodies[0]), &body); err != nil {
		t.Fatal(err)
	}
	expect(t, fmt.Sprint(body["spool_ids"]), fmt.Sprint([]any{spool}))
	expect(t, fmt.Sprint(body["location_ids"]), fmt.Sprint([]any{place}))
	expect(t, body["format"], any("pdf"))
	key := h.store.Keys.Derive(AssertionKeyInfo)
	expect(t, req.Header.Get(AssertionHeader), Assertion(key, RouteLabels, d.id, "t1", owner,
		h.clock.now().Add(AssertionTTL)))
}

func TestTaskLabelsTakesAPlaceByItsCode(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	spool, place := h.labelsTask(func(s string, _ int, _ string, p int) string {
		return fmt.Sprintf(`["spool:%s","location:L-%d"]`, s, p)
	})
	h.store.Labels = &fakeLabels{}
	py := h.python(200, labelsPDF)
	py.mediaType = "application/pdf"
	expectStatus(t, h.send("POST", "/api/v1/devices/task-labels?id=t1&block=1", d.token, "", nil), 202)
	var body map[string]any
	if err := json.Unmarshal([]byte(py.bodies[0]), &body); err != nil {
		t.Fatal(err)
	}
	expect(t, fmt.Sprint(body["spool_ids"]), fmt.Sprint([]any{spool}))
	expect(t, fmt.Sprint(body["location_ids"]), fmt.Sprint([]any{place}))
}

func TestTaskLabelsPrintsOnceWhileAPressRuns(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	h.labelsTask(func(s string, _ int, _ string, _ int) string { return `["spool:` + s + `"]` })
	labels := &fakeLabels{started: make(chan struct{}, 1), hold: make(chan struct{})}
	h.store.Labels = labels
	py := h.python(200, labelsPDF)
	py.mediaType = "application/pdf"
	first := make(chan int)
	go func() {
		first <- h.send("POST", "/api/v1/devices/task-labels?id=t1&block=1", d.token, "", nil).status
	}()
	<-labels.started
	again := h.send("POST", "/api/v1/devices/task-labels?id=t1&block=1", d.token, "", nil)
	expectStatus(t, again, 409)
	expect(t, again.body["reason"], any("labels_printing"))
	expectStatus(t, h.send("POST", "/api/v1/devices/task-labels?id=t1&block=01", d.token, "", nil), 409)
	close(labels.hold)
	expect(t, <-first, 202)
	expectStatus(t, h.send("POST", "/api/v1/devices/task-labels?id=t1&block=1", d.token, "", nil), 202)
	if len(labels.docs) != 2 {
		t.Fatalf("%d prints, want 2", len(labels.docs))
	}
}

func TestTaskLabelsOnlyForAPrintLabelsBlock(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	h.labelsTask(func(s string, _ int, _ string, _ int) string { return `["spool:` + s + `"]` })
	h.store.Labels = &fakeLabels{}
	py := h.python(200, labelsPDF)
	for _, q := range []string{"id=t1&block=0", "id=t1&block=2", "id=t1&block=x", "id=t1", "id=t2&block=1"} {
		got := h.send("POST", "/api/v1/devices/task-labels?"+q, d.token, "", nil)
		expectStatus(t, got, 404)
	}
	if len(py.requests) != 0 {
		t.Fatal("a render went to Python")
	}
}

func TestTaskLabelsRefusesACodeThatNamesNothing(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	h.labelsTask(func(string, int, string, int) string { return `["spool:S-99999"]` })
	h.store.Labels = &fakeLabels{}
	py := h.python(200, labelsPDF)
	got := h.send("POST", "/api/v1/devices/task-labels?id=t1&block=1", d.token, "", nil)
	expectStatus(t, got, 422)
	expect(t, got.body["reason"], any("label_ref_unknown"))
	if len(py.requests) != 0 {
		t.Fatal("a render went to Python")
	}
}

func TestTaskLabelsWithNoSavedQueueRendersNothing(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	h.labelsTask(func(s string, _ int, _ string, _ int) string { return `["spool:` + s + `"]` })
	h.store.Labels = &fakeLabels{check: labelprint.ErrNoQueue}
	py := h.python(200, labelsPDF)
	got := h.send("POST", "/api/v1/devices/task-labels?id=t1&block=1", d.token, "", nil)
	expectStatus(t, got, 409)
	expect(t, got.body["reason"], any("label_queue_unset"))
	if len(py.requests) != 0 {
		t.Fatal("a render went to Python")
	}
}

func TestTaskLabelsPassesBackTheRendersRefusal(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	h.labelsTask(func(s string, _ int, _ string, _ int) string { return `["spool:` + s + `"]` })
	labels := &fakeLabels{}
	h.store.Labels = labels
	h.python(404, `{"detail":"no such spool"}`)
	got := h.send("POST", "/api/v1/devices/task-labels?id=t1&block=1", d.token, "", nil)
	expectStatus(t, got, 404)
	expect(t, got.raw, `{"detail":"no such spool"}`)
	if len(labels.docs) != 0 {
		t.Fatal("printed")
	}
	if len(labels.failures) != 1 || labels.failures[0] != "the labels route answered HTTP 404" ||
		labels.attempts[0].Labels != 1 || labels.attempts[0].Principal != owner {
		t.Fatalf("recorded %q %+v", labels.failures, labels.attempts)
	}
}

// A device paired with auth off belongs to the browser's user, whose activity is "browser"'s.
func TestTaskLabelsRecordsAnAuthOffDevicesFailureAsTheBrowsers(t *testing.T) {
	h := newHarness(t, auth.Off)
	d := h.pair("")
	h.labelsTask(func(s string, _ int, _ string, _ int) string { return `["spool:` + s + `"]` })
	labels := &fakeLabels{}
	h.store.Labels = labels
	h.python(503, `{"detail":"no font"}`)
	expectStatus(t, h.send("POST", "/api/v1/devices/task-labels?id=t1&block=1", d.token, "", nil), 503)
	if len(labels.attempts) != 1 || labels.attempts[0].Principal != "browser" {
		t.Fatalf("recorded %+v", labels.attempts)
	}
}

func TestTaskLabelsAnswersThePrintersRefusal(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	h.labelsTask(func(s string, _ int, _ string, _ int) string { return `["spool:` + s + `"]` })
	h.store.Labels = &fakeLabels{print: labelprint.ErrQueueUnknown}
	py := h.python(200, labelsPDF)
	py.mediaType = "application/pdf"
	got := h.send("POST", "/api/v1/devices/task-labels?id=t1&block=1", d.token, "", nil)
	expectStatus(t, got, 422)
	expect(t, got.body["reason"], any("label_queue_unknown"))
}

func TestTaskLabelsWithNoPrinterIs503(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	h.labelsTask(func(s string, _ int, _ string, _ int) string { return `["spool:` + s + `"]` })
	got := h.send("POST", "/api/v1/devices/task-labels?id=t1&block=1", d.token, "", nil)
	expectStatus(t, got, 503)
	expect(t, got.body["reason"], any("label_printing_unavailable"))
}
