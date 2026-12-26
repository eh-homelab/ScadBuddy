package labelprint

import (
	"context"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/bus"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

var pollNow = time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)

func TestNotCompletedSendsGetJobsAndReadsEachJob(t *testing.T) {
	f := newFakeCUPS(t, nil)
	f.setJobs(
		fakeJob{ID: 41, Queue: "Zebra", State: 3, Age: 15 * time.Minute},
		fakeJob{ID: 42, Queue: "Other", State: 5, Age: time.Minute},
	)
	c := newClient(f)
	c.Now = func() time.Time { return pollNow }
	jobs, err := c.NotCompleted(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	want := []WaitingJob{
		{Queue: "Zebra", ID: 41, State: "pending", Created: pollNow.Add(-15 * time.Minute)},
		{Queue: "Other", ID: 42, State: "processing", Created: pollNow.Add(-time.Minute)},
	}
	if !reflect.DeepEqual(jobs, want) {
		t.Fatalf("jobs %+v, want %+v", jobs, want)
	}
	reqs := f.recorded()
	if len(reqs) != 1 || reqs[0].Msg.Code != 0x000A || reqs[0].Path != "/" {
		t.Fatalf("requests %+v", reqs)
	}
	m := reqs[0].Msg
	if got := m.Strings(TagOperation, "which-jobs"); !reflect.DeepEqual(got, []string{"not-completed"}) {
		t.Fatalf("which-jobs %v", got)
	}
	if got := m.Strings(TagOperation, "requested-attributes"); !reflect.DeepEqual(got, jobAttrs) {
		t.Fatalf("requested-attributes %v", got)
	}
	if got := m.Strings(TagOperation, "printer-uri"); !reflect.DeepEqual(got, []string{"ipp://" + f.URL.Host + "/"}) {
		t.Fatalf("printer-uri %v", got)
	}
}

func TestNotCompletedReadsTheDateTimeWhenNoUpTimeIsGiven(t *testing.T) {
	f := newFakeCUPS(t, nil)
	at := time.Date(2026, 12, 22, 11, 30, 5, 0, time.UTC)
	f.setJobs(fakeJob{ID: 3, Queue: "Zebra", State: 4, NoUpTime: true, At: at}, fakeJob{ID: 4, Queue: "Zebra", NoUpTime: true})
	jobs, err := newClient(f).NotCompleted(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(jobs) != 2 || !jobs[0].Created.Equal(at) || jobs[0].State != "pending-held" || !jobs[1].Created.IsZero() {
		t.Fatalf("jobs %+v", jobs)
	}
}

func TestNotCompletedRefusedIsAnError(t *testing.T) {
	f := newFakeCUPS(t, nil)
	f.setJobsStatus(0x0400)
	if _, err := newClient(f).NotCompleted(context.Background()); err == nil {
		t.Fatal("a refused Get-Jobs read as no jobs")
	}
}

func TestDateTimeDecodesRFC2579(t *testing.T) {
	v := []byte{0x07, 0xEA, 12, 22, 7, 30, 5, 3, '-', 5, 0}
	m := Message{Attrs: []Attr{{Group: TagJob, Name: "date-time-at-creation", Tag: TagDateTime, Values: [][]byte{v}}}}
	got, ok := m.DateTime(TagJob, "date-time-at-creation")
	want := time.Date(2026, 12, 22, 12, 30, 5, 300*int(time.Millisecond), time.UTC)
	if !ok || !got.Equal(want) {
		t.Fatalf("got %v %v, want %v", got, ok, want)
	}
	for _, bad := range [][]byte{v[:10], {0x07, 0xEA, 13, 22, 7, 30, 5, 3, '-', 5, 0}, {0x07, 0xEA, 12, 22, 7, 30, 5, 3, 'x', 5, 0}} {
		m.Attrs[0].Values = [][]byte{bad}
		if _, ok := m.DateTime(TagJob, "date-time-at-creation"); ok {
			t.Fatalf("% x read as a time", bad)
		}
	}
}

func TestQueueOfURI(t *testing.T) {
	for raw, want := range map[string]string{
		"ipp://cups:631/printers/Zebra":     "Zebra",
		"ipp://cups/sub/printers/Zebra_2x1": "Zebra_2x1",
		"ipp://cups/classes/labels":         "labels",
		"ipp://cups/jobs/4":                 "",
		"ipp://cups/printers/bad%20name":    "",
		"::":                                "",
	} {
		if got := queueOfURI(raw); got != want {
			t.Errorf("%q: %q, want %q", raw, got, want)
		}
	}
}

func TestConditionsOfQueuesAndJobs(t *testing.T) {
	queues := []Queue{
		{Name: "A", State: "stopped", StateMessage: "Out of labels", Accepting: false,
			StateReasons: []string{"media-empty-error", "paused", "cover-open"}},
		{Name: "B", State: "idle", Accepting: true,
			StateReasons: []string{"none", "media-needed-warning", "door-open-report", "marker-supply-low-warning"}},
		{Name: "C", State: "stopped", Accepting: true,
			StateReasons: []string{"spool-area-full-error", "fuser-over-temp-error", "media-jam", "media-needed-error", "door-open"}},
		{Name: "D", State: "idle", Accepting: true, StateReasons: []string{"paused"}},
	}
	jobs := []WaitingJob{
		{Queue: "B", ID: 9, Created: pollNow.Add(-20 * time.Minute)},
		{Queue: "B", ID: 8, Created: pollNow.Add(-30 * time.Minute)},
		{Queue: "B", ID: 10, Created: pollNow.Add(-9 * time.Minute)},
		{Queue: "C", ID: 11, Created: pollNow.Add(-5 * time.Minute)},
		{Queue: "C", ID: 12},
		{Queue: "D", ID: 13, State: "pending-held", Created: pollNow.Add(-time.Hour)},
		{Queue: "D", ID: 14, State: "processing-stopped", Created: pollNow.Add(-15 * time.Minute)},
	}
	got := Conditions(queues, jobs, pollNow, 10*time.Minute)
	want := []Condition{
		{Queue: "A", Kind: KindCoverOpen, Since: pollNow},
		{Queue: "A", Kind: KindMediaEmpty, Since: pollNow},
		{Queue: "A", Kind: KindQueueNotAccepting, Since: pollNow},
		{Queue: "A", Kind: KindQueueStopped, Detail: "Out of labels", Since: pollNow},
		{Queue: "B", Kind: KindJobWaiting, Detail: "8", Since: pollNow.Add(-30 * time.Minute)},
		{Queue: "C", Kind: KindDoorOpen, Since: pollNow},
		{Queue: "C", Kind: KindMediaNeeded, Since: pollNow},
		{Queue: "C", Kind: KindPrinterError, Detail: "fuser-over-temp, spool-area-full", Since: pollNow},
		{Queue: "C", Kind: KindQueueStopped, Since: pollNow},
		{Queue: "D", Kind: KindJobWaiting, Detail: "14", Since: pollNow.Add(-15 * time.Minute)},
		{Queue: "D", Kind: KindPaused, Since: pollNow},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("conditions\n%+v\nwant\n%+v", got, want)
	}
}

func TestSplitReason(t *testing.T) {
	for in, want := range map[string][2]string{
		"media-empty-error":   {"media-empty", "error"},
		"media-empty-warning": {"media-empty", "warning"},
		"media-empty-report":  {"media-empty", "report"},
		"media-empty":         {"media-empty", ""},
		"none":                {"none", ""},
	} {
		if k, s := splitReason(in); k != want[0] || s != want[1] {
			t.Errorf("%q: %q %q, want %v", in, k, s, want)
		}
	}
}

// needsYouEvents counts the needs_you.changed events of the label printers' source.
func needsYouEvents(t *testing.T, pool *pgxpool.Pool) int {
	t.Helper()
	var n int
	if err := pool.QueryRow(context.Background(), `SELECT count(*) FROM events
		WHERE kind = 'needs_you.changed' AND payload->>'source' = $1`, NeedsYouSource).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

type storedCondition struct {
	Condition
	UpdatedAt time.Time
}

func storedConditions(t *testing.T, pool *pgxpool.Pool, server string) []storedCondition {
	t.Helper()
	rows, err := pool.Query(context.Background(), `SELECT queue, kind, detail, since, updated_at
		FROM label_print_conditions WHERE server = $1 ORDER BY queue, kind`, server)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []storedCondition
	for rows.Next() {
		var c storedCondition
		if err := rows.Scan(&c.Queue, &c.Kind, &c.Detail, &c.Since, &c.UpdatedAt); err != nil {
			t.Fatal(err)
		}
		c.Since, c.UpdatedAt = c.Since.UTC(), c.UpdatedAt.UTC()
		out = append(out, c)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestReplaceConditionsKeepsSinceAndPublishesOnlyOnAChange(t *testing.T) {
	f := newFakeCUPS(t, nil)
	pool := savedService(t, f, nil).Pool
	ctx := context.Background()
	first := []Condition{
		{Queue: "Zebra", Kind: KindPaused, Since: pollNow},
		{Queue: "Zebra", Kind: KindJobWaiting, Detail: "8", Since: pollNow.Add(-20 * time.Minute)},
	}
	if changed, err := ReplaceConditions(ctx, pool, StoredServer, pollNow, first); err != nil || !changed {
		t.Fatalf("first write: %v %v", changed, err)
	}
	if n := needsYouEvents(t, pool); n != 1 {
		t.Fatalf("the first write published %d events, want 1", n)
	}

	// The next poll sees the same conditions: since stays, updated_at moves, nothing published.
	later := pollNow.Add(time.Minute)
	again := []Condition{
		{Queue: "Zebra", Kind: KindPaused, Since: later},
		{Queue: "Zebra", Kind: KindJobWaiting, Detail: "8", Since: pollNow.Add(-20*time.Minute + 2*time.Second)},
	}
	if changed, err := ReplaceConditions(ctx, pool, StoredServer, later, again); err != nil || changed {
		t.Fatalf("same set: %v %v", changed, err)
	}
	got := storedConditions(t, pool, StoredServer)
	want := []storedCondition{
		{Condition{Queue: "Zebra", Kind: KindJobWaiting, Detail: "8", Since: pollNow.Add(-20 * time.Minute)}, later},
		{Condition{Queue: "Zebra", Kind: KindPaused, Since: pollNow}, later},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("stored\n%+v\nwant\n%+v", got, want)
	}
	if n := needsYouEvents(t, pool); n != 1 {
		t.Fatalf("an unchanged set published; %d events", n)
	}

	// Another job waits now, and the pause is over: one event for the whole set.
	last := later.Add(time.Minute)
	moved := []Condition{{Queue: "Zebra", Kind: KindJobWaiting, Detail: "9", Since: pollNow.Add(-11 * time.Minute)}}
	if changed, err := ReplaceConditions(ctx, pool, StoredServer, last, moved); err != nil || !changed {
		t.Fatalf("changed set: %v %v", changed, err)
	}
	got = storedConditions(t, pool, StoredServer)
	want = []storedCondition{{moved[0], last}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("stored\n%+v\nwant\n%+v", got, want)
	}
	if n := needsYouEvents(t, pool); n != 2 {
		t.Fatalf("the changed set published %d events in all, want 2", n)
	}

	// Another server's set is its own.
	if _, err := ReplaceConditions(ctx, pool, "other", last, nil); err != nil {
		t.Fatal(err)
	}
	if len(storedConditions(t, pool, StoredServer)) != 1 {
		t.Fatal("another server's write touched this server's set")
	}
}

func TestPollStoresTheConditionsAndAFailedReadKeepsThem(t *testing.T) {
	f := newFakeCUPS(t, []fakeQueue{{Name: "Zebra", State: 5, Reasons: []string{"paused"}}})
	f.setJobs(fakeJob{ID: 5, Queue: "Zebra", State: 3, Age: 12 * time.Minute})
	s := savedService(t, f, nil)
	ctx := context.Background()
	n, changed, err := s.Poll(ctx, StoredServer, pollNow)
	if err != nil || n != 2 || !changed {
		t.Fatalf("poll: %d %v %v", n, changed, err)
	}
	kinds := func() []string {
		var out []string
		for _, c := range storedConditions(t, s.Pool, StoredServer) {
			out = append(out, c.Kind)
		}
		return out
	}
	if got := kinds(); !reflect.DeepEqual(got, []string{KindJobWaiting, KindQueueStopped}) {
		t.Fatalf("stored %v", got)
	}
	for _, fail := range []func(){
		func() { f.setListStatus(0x0500) },
		func() { f.setListStatus(0); f.setJobsStatus(0x0500) },
	} {
		fail()
		if _, _, err := s.Poll(ctx, StoredServer, pollNow.Add(time.Minute)); err == nil {
			t.Fatal("a refused read polled")
		}
		if got := kinds(); !reflect.DeepEqual(got, []string{KindJobWaiting, KindQueueStopped}) {
			t.Fatalf("a failed read changed the set: %v", got)
		}
	}
	f.setJobsStatus(0)
	f.setQueues(fakeQueue{Name: "Zebra", State: 3, Reasons: []string{"none"}})
	f.setJobs()
	if n, changed, err := s.Poll(ctx, StoredServer, pollNow.Add(2*time.Minute)); err != nil || n != 0 || !changed {
		t.Fatalf("clear poll: %d %v %v", n, changed, err)
	}
	if got := kinds(); len(got) != 0 {
		t.Fatalf("cleared conditions stay: %v", got)
	}
}

func TestAFailedPollDropsTheConditionsNoPollSawWithinStaleAfter(t *testing.T) {
	f := newFakeCUPS(t, []fakeQueue{{Name: "Zebra", State: 5}})
	s := savedService(t, f, nil)
	s.Now = func() time.Time { return pollNow.Add(StaleAfter) }
	ctx := context.Background()
	if _, _, err := s.Poll(ctx, StoredServer, pollNow); err != nil {
		t.Fatal(err)
	}
	if _, err := ReplaceConditions(ctx, s.Pool, "other", pollNow.Add(-time.Minute),
		[]Condition{{Queue: "Yak", Kind: KindPaused}}); err != nil {
		t.Fatal(err)
	}
	listed := func() []string {
		conds, err := ListConditions(ctx, s.Pool, s.now())
		if err != nil {
			t.Fatal(err)
		}
		var out []string
		for _, c := range conds {
			out = append(out, c.Queue+"/"+c.Kind)
		}
		return out
	}
	// The other server's row is past StaleAfter at Now, so the route lists it no more.
	if got := listed(); !slices.Equal(got, []string{"Zebra/queue_stopped"}) {
		t.Fatalf("listed %v", got)
	}
	f.setListStatus(0x0500)
	if _, _, err := s.Poll(ctx, StoredServer, pollNow.Add(StaleAfter)); err == nil {
		t.Fatal("a refused read polled")
	}
	if got := storedConditions(t, s.Pool, StoredServer); len(got) != 1 {
		t.Fatalf("a failed poll within StaleAfter dropped %v", got)
	}
	if _, _, err := s.Poll(ctx, StoredServer, pollNow.Add(StaleAfter+time.Second)); err == nil {
		t.Fatal("a refused read polled")
	}
	if got := storedConditions(t, s.Pool, StoredServer); len(got) != 0 {
		t.Fatalf("a failed poll past StaleAfter kept %v", got)
	}
	if got := storedConditions(t, s.Pool, "other"); len(got) != 0 {
		t.Fatalf("the stale conditions of a server that is not polled stay: %v", got)
	}
}

// A server that is no longer polled: its rows go once they are stale, and a page that follows
// the list hears it (#11374).
func TestTheStaleConditionsOfAnUnpolledServerPublishTheirEnd(t *testing.T) {
	pool := testdb.New(t)
	now := time.Now()
	for server, seen := range map[string]time.Time{"gone": now.Add(-StaleAfter - time.Second), "polled": now} {
		if _, err := ReplaceConditions(t.Context(), pool, server, seen, []Condition{{Queue: "Zebra", Kind: KindPaused}}); err != nil {
			t.Fatal(err)
		}
	}
	hub := bus.NewHub(pool, nil)
	t.Cleanup(hub.Close)
	sub, err := hub.Subscribe(bus.Options{Transport: "ws", Limit: 8, Keep: func(n *bus.Notice) bool {
		return n.Event != nil && slices.Contains(n.Event.Topics(), "needs-you:"+NeedsYouSource)
	}})
	if err != nil {
		t.Fatal(err)
	}
	defer sub.Close()
	ctx, stop := context.WithCancel(t.Context())
	defer stop()
	go RunDropStale(ctx, pool, time.Minute)
	if it, ok := sub.Next(t.Context(), 10*time.Second); !ok || it.Notice == nil {
		t.Fatalf("no needs_you.changed: %+v", it)
	}
	if gone, polled := storedConditions(t, pool, "gone"), storedConditions(t, pool, "polled"); len(gone) != 0 || len(polled) != 1 {
		t.Fatalf("stored: gone %v, polled %v", gone, polled)
	}
}

// A stale row that is deleted while a poll sees its condition again is written again.
func TestReplaceConditionsKeepsAConditionWhoseStaleRowGoesBesideIt(t *testing.T) {
	pool := testdb.New(t)
	ctx := t.Context()
	conds := []Condition{{Queue: "Zebra", Kind: KindPaused}}
	if _, err := ReplaceConditions(ctx, pool, StoredServer, pollNow, conds); err != nil {
		t.Fatal(err)
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(context.Background()) }()
	if _, err := tx.Exec(ctx, `DELETE FROM label_print_conditions`); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		_, err := ReplaceConditions(ctx, pool, StoredServer, pollNow.Add(StaleAfter+time.Minute), conds)
		done <- err
	}()
	for end := time.Now().Add(10 * time.Second); ; time.Sleep(5 * time.Millisecond) {
		var waits bool
		if err := pool.QueryRow(ctx, `SELECT EXISTS (SELECT FROM pg_stat_activity
			WHERE datname = current_database() AND wait_event_type = 'Lock')`).Scan(&waits); err != nil {
			t.Fatal(err)
		}
		if waits {
			break
		}
		if time.Now().After(end) {
			t.Fatal("the write did not wait for the delete")
		}
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if got := storedConditions(t, pool, StoredServer); len(got) != 1 {
		t.Fatalf("stored %v", got)
	}
}

func TestPollReadsTheStoredWait(t *testing.T) {
	f := newFakeCUPS(t, []fakeQueue{{Name: "Zebra", State: 3, Reasons: []string{"none"}}})
	f.setJobs(fakeJob{ID: 5, Queue: "Zebra", State: 3, Age: 12 * time.Minute})
	s := savedService(t, f, nil)
	ctx := context.Background()
	for _, tc := range []struct {
		stored string
		want   int
	}{
		{"", 1},       // no row: 10 minutes
		{"null", 1},   // null: 10 minutes
		{"15", 0},     // 15 minutes
		{"5", 1},      // 5 minutes
		{"0", 1},      // out of bounds: the default
		{"2.5", 1},    // not whole: the default
		{`"15"`, 1},   // not a number: the default
		{"100000", 1}, // past the bound: the default
	} {
		if _, err := s.Pool.Exec(ctx, `DELETE FROM settings WHERE name = $1`, WaitSetting); err != nil {
			t.Fatal(err)
		}
		if tc.stored != "" {
			if _, err := s.Pool.Exec(ctx, `INSERT INTO settings (name, value) VALUES ($1, $2::jsonb)`, WaitSetting, tc.stored); err != nil {
				t.Fatal(err)
			}
		}
		n, _, err := s.Poll(ctx, StoredServer, pollNow)
		if err != nil || n != tc.want {
			t.Errorf("stored %q: %d conditions %v, want %d", tc.stored, n, err, tc.want)
		}
	}
}

func TestConditionsRouteListsTheOldestFirst(t *testing.T) {
	f := newFakeCUPS(t, nil)
	s := savedService(t, f, nil)
	s.Now = func() time.Time { return pollNow }
	base := serveRoutes(t, s)
	if got := call(t, base, "GET", conditionsPath, nil); got.status != 200 || strings.TrimSpace(got.raw) != `{"conditions":[]}` {
		t.Fatalf("empty: %d %s", got.status, got.raw)
	}
	conds := []Condition{
		{Queue: "Zebra", Kind: KindPaused, Since: pollNow},
		{Queue: "Zebra", Kind: KindJobWaiting, Detail: "8", Since: pollNow.Add(-20 * time.Minute)},
		{Queue: "Zulu", Kind: KindQueueStopped, Detail: "Stopped by someone@example.com", Since: pollNow.Add(-time.Hour)},
	}
	if _, err := ReplaceConditions(context.Background(), s.Pool, StoredServer, pollNow, conds); err != nil {
		t.Fatal(err)
	}
	got := call(t, base, "GET", conditionsPath, nil)
	if got.status != 200 {
		t.Fatalf("%d %s", got.status, got.raw)
	}
	list, _ := got.body["conditions"].([]any)
	var order []string
	for _, one := range list {
		c := one.(map[string]any)
		order = append(order, c["queue"].(string)+"/"+c["kind"].(string)+"/"+c["since"].(string))
	}
	want := []string{
		"Zulu/queue_stopped/2026-12-22T11:00:00Z",
		"Zebra/job_waiting/2026-12-22T11:40:00Z",
		"Zebra/paused/2026-12-22T12:00:00Z",
	}
	if !slices.Equal(order, want) {
		t.Fatalf("order %v, want %v", order, want)
	}
	if list[0].(map[string]any)["detail"] != "Stopped by someone@example.com" {
		t.Fatalf("detail %v", list[0])
	}
}
