package report

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/registry"
)

type call struct {
	kind, session, status string
}

type fakeRegistry struct {
	calls      []call
	sessionErr []error // answers to PutSession, in order; nil after
	machineErr []error
}

func (f *fakeRegistry) PutMachine(_ context.Context, m discover.Machine) error {
	f.calls = append(f.calls, call{kind: "machine"})
	if len(f.machineErr) > 0 {
		err := f.machineErr[0]
		f.machineErr = f.machineErr[1:]
		return err
	}
	return nil
}

func (f *fakeRegistry) PutSession(_ context.Context, _ string, r discover.Row) error {
	f.calls = append(f.calls, call{kind: "session", session: r.SessionID, status: r.Status})
	if len(f.sessionErr) > 0 {
		err := f.sessionErr[0]
		f.sessionErr = f.sessionErr[1:]
		return err
	}
	return nil
}

func (f *fakeRegistry) take() []call {
	c := f.calls
	f.calls = nil
	return c
}

type clock struct{ t time.Time }

func (c *clock) now() time.Time { return c.t }

func rows(statuses ...string) []discover.Row {
	ids := []string{"aaaaaaaa-1111-4111-8111-111111111111", "bbbbbbbb-2222-4222-8222-222222222222"}
	var out []discover.Row
	for i, s := range statuses {
		out = append(out, discover.Row{SessionID: ids[i], Live: true, PID: 100 + i, ProcStart: "1", Cwd: "/w", ConfigDir: "/c", Status: s})
	}
	return out
}

func newReporter(reg *fakeRegistry, c *clock) *Reporter {
	r := New(reg, discover.Machine{ID: "m"}, 5*time.Minute)
	r.now = c.now
	return r
}

func TestChangedOnly(t *testing.T) {
	reg := &fakeRegistry{}
	c := &clock{time.Unix(1_800_000_000, 0)}
	r := newReporter(reg, c)
	ctx := context.Background()

	if err := r.Report(ctx, rows("busy", "idle")); err != nil {
		t.Fatal(err)
	}
	if got := reg.take(); len(got) != 3 || got[0].kind != "machine" {
		t.Fatalf("first scan: %+v", got)
	}

	c.t = c.t.Add(10 * time.Second)
	_ = r.Report(ctx, rows("busy", "idle"))
	if got := reg.take(); len(got) != 0 {
		t.Fatalf("nothing changed, but sent %+v", got)
	}

	c.t = c.t.Add(10 * time.Second)
	_ = r.Report(ctx, rows("idle", "idle"))
	if got := reg.take(); len(got) != 1 || got[0].status != "idle" || got[0].session != rows("x")[0].SessionID {
		t.Fatalf("one changed: %+v", got)
	}

	// After the refresh interval, everything is sent again: the machine and each row.
	c.t = c.t.Add(5 * time.Minute)
	_ = r.Report(ctx, rows("idle", "idle"))
	if got := reg.take(); len(got) != 3 {
		t.Fatalf("refresh: %+v", got)
	}

	// A session that goes and comes back is sent again.
	c.t = c.t.Add(10 * time.Second)
	_ = r.Report(ctx, rows("idle"))
	_ = r.Report(ctx, rows("idle", "idle"))
	if got := reg.take(); len(got) != 1 || got[0].session != rows("x", "y")[1].SessionID {
		t.Fatalf("came back: %+v", got)
	}
}

func TestFailedSendIsRetried(t *testing.T) {
	reg := &fakeRegistry{sessionErr: []error{&registry.ProblemError{Status: 503}}}
	c := &clock{time.Unix(1_800_000_000, 0)}
	r := newReporter(reg, c)
	if err := r.Report(context.Background(), rows("busy")); err == nil {
		t.Fatal("the failure was not reported")
	}
	reg.take()
	c.t = c.t.Add(10 * time.Second)
	_ = r.Report(context.Background(), rows("busy"))
	if got := reg.take(); len(got) != 1 || got[0].kind != "session" {
		t.Fatalf("not retried: %+v", got)
	}
}

func TestUnknownMachineRegistersAgain(t *testing.T) {
	reg := &fakeRegistry{}
	c := &clock{time.Unix(1_800_000_000, 0)}
	r := newReporter(reg, c)
	_ = r.Report(context.Background(), rows("busy"))
	reg.take()

	reg.sessionErr = []error{registry.ErrUnknownMachine}
	if err := r.Report(context.Background(), rows("idle")); err != nil {
		t.Fatal(err)
	}
	got := reg.take()
	want := []string{"session", "machine", "session"}
	if len(got) != len(want) {
		t.Fatalf("%+v", got)
	}
	for i, k := range want {
		if got[i].kind != k {
			t.Fatalf("%+v, want %v", got, want)
		}
	}
}

// #8804: core refuses the machine on the re-register path. That 422 is the machine's, so the
// session is not held back as refused: the scan stops, and the next one registers the machine
// and sends the session.
func TestARefusedReRegisterIsNotTheSessionsRefusal(t *testing.T) {
	reg := &fakeRegistry{}
	c := &clock{time.Unix(1_800_000_000, 0)}
	r := newReporter(reg, c)
	var refused int
	r.logRefused = func(string, error) { refused++ }
	_ = r.Report(context.Background(), rows("busy"))
	reg.take()

	machine := &registry.ProblemError{Status: 422, Detail: "hostname too long"}
	reg.sessionErr = []error{registry.ErrUnknownMachine}
	reg.machineErr = []error{machine}
	if err := r.Report(context.Background(), rows("idle")); !errors.Is(err, machine) {
		t.Fatalf("err %v, want the machine's refusal", err)
	}
	if got := reg.take(); len(got) != 2 || got[0].kind != "session" || got[1].kind != "machine" {
		t.Fatalf("%+v, want session then machine", got)
	}
	if len(r.refused) != 0 || refused != 0 {
		t.Fatalf("refused %v (logged %d), want the session not held back", r.refused, refused)
	}

	if err := r.Report(context.Background(), rows("idle")); err != nil {
		t.Fatal(err)
	}
	got := reg.take()
	if len(got) != 2 || got[0].kind != "machine" || got[1].kind != "session" || got[1].status != "idle" {
		t.Fatalf("%+v, want machine then the idle session", got)
	}
}

// #8885: a re-register that fails for a reason other than a 422 (here a 503) stops the scan
// too, as a failed machine send does: the next row waits for the next scan, which registers
// the machine and sends both rows.
func TestATransientReRegisterFailureStopsTheScan(t *testing.T) {
	reg := &fakeRegistry{}
	c := &clock{time.Unix(1_800_000_000, 0)}
	r := newReporter(reg, c)
	_ = r.Report(context.Background(), rows("busy", "busy"))
	reg.take()

	down := &registry.ProblemError{Status: 503}
	reg.sessionErr = []error{registry.ErrUnknownMachine}
	reg.machineErr = []error{down}
	if err := r.Report(context.Background(), rows("idle", "idle")); !errors.Is(err, down) {
		t.Fatalf("err %v, want the machine's 503", err)
	}
	if got := reg.take(); len(got) != 2 || got[0].kind != "session" || got[1].kind != "machine" {
		t.Fatalf("%+v, want one session, then the machine, and no second row", got)
	}

	if err := r.Report(context.Background(), rows("idle", "idle")); err != nil {
		t.Fatal(err)
	}
	got := reg.take()
	if len(got) != 3 || got[0].kind != "machine" || got[1].kind != "session" || got[2].kind != "session" {
		t.Fatalf("%+v, want the machine, then both rows", got)
	}
}

func TestRouteMissingBacksOff(t *testing.T) {
	reg := &fakeRegistry{machineErr: []error{registry.ErrRouteMissing, registry.ErrRouteMissing}}
	c := &clock{time.Unix(1_800_000_000, 0)}
	r := newReporter(reg, c)
	var logged int
	r.logRouteMissing = func() { logged++ }

	for i := 0; i < 2; i++ {
		if err := r.Report(context.Background(), rows("busy", "idle")); !errors.Is(err, registry.ErrRouteMissing) {
			t.Fatalf("scan %d: %v", i, err)
		}
		// The scan stops at the first route-missing answer: no session is tried.
		if got := reg.take(); len(got) != 1 || got[0].kind != "machine" {
			t.Fatalf("scan %d: %+v", i, got)
		}
		c.t = c.t.Add(10 * time.Second)
	}
	if logged != 1 {
		t.Fatalf("logged %d times, want once", logged)
	}
	// The next scan, with the new core, sends everything.
	if err := r.Report(context.Background(), rows("busy", "idle")); err != nil {
		t.Fatal(err)
	}
	if got := reg.take(); len(got) != 3 {
		t.Fatalf("%+v", got)
	}
}

// ended is n rows of sessions whose process has ended (#8612).
func ended(n int) []discover.Row {
	var out []discover.Row
	for i := 0; i < n; i++ {
		out = append(out, discover.Row{SessionID: fmt.Sprintf("eeeeeeee-0000-4000-8000-%012d", i), ConfigDir: "/c"})
	}
	return out
}

// report is one scan's: Report, then as much of the backlog as may follow it.
func report(r *Reporter, rows []discover.Row) error {
	err := r.Report(context.Background(), rows)
	r.Backlog(context.Background(), func() bool { return false })
	return err
}

// Ended sessions are sent once each, a few after each scan, and never again
// on the refresh: their last_seen means nothing.
func TestEndedSessionsAreSentOnceAFewAtATime(t *testing.T) {
	reg := &fakeRegistry{}
	c := &clock{time.Unix(1_800_000_000, 0)}
	r := newReporter(reg, c)
	r.endedPerScan = 2
	all := append(rows("busy"), ended(3)...)
	_ = report(r, all)
	got := reg.take()
	if len(got) != 4 || got[1].session != rows("x")[0].SessionID {
		t.Fatalf("first scan: %+v", got)
	}
	c.t = c.t.Add(10 * time.Second)
	_ = report(r, all)
	if got := reg.take(); len(got) != 1 || got[0].session != ended(3)[2].SessionID {
		t.Fatalf("second scan: %+v", got)
	}
	c.t = c.t.Add(10 * time.Minute)
	_ = report(r, all)
	got = reg.take()
	if len(got) != 2 || got[0].kind != "machine" || got[1].session != rows("x")[0].SessionID {
		t.Fatalf("refresh sends the machine and the live row only: %+v", got)
	}
	// One that changes (it continued in another session) is sent again.
	changed := append(rows("busy"), ended(3)...)
	changed[2].ContinuedIn = "ffffffff-0000-4000-8000-000000000000"
	_ = r.Report(context.Background(), changed) // news: no wait for the backlog

	if got := reg.take(); len(got) != 1 || got[0].session != changed[2].SessionID {
		t.Fatalf("changed: %+v", got)
	}
}

// A failed ended row waits for the refresh interval before it is tried again, so one that
// core refuses for good never takes every scan's turn.
func TestAFailedEndedSessionWaits(t *testing.T) {
	reg := &fakeRegistry{sessionErr: []error{&registry.ProblemError{Status: 409, Reason: "handle-taken"}}}
	c := &clock{time.Unix(1_800_000_000, 0)}
	r := newReporter(reg, c)
	_ = report(r, ended(1))
	reg.take()
	c.t = c.t.Add(10 * time.Second)
	_ = report(r, ended(1))
	if got := reg.take(); len(got) != 0 {
		t.Fatalf("retried at once: %+v", got)
	}
	c.t = c.t.Add(10 * time.Minute)
	_ = report(r, ended(1))
	if got := reg.take(); len(got) != 2 {
		t.Fatalf("not retried after the refresh: %+v", got)
	}
}

// What changed since fleetd started never waits for the ended sessions that core has to get again
// after a restart: Report sends none of those, and all of the news.
func TestNewsDoesNotWaitForTheBacklog(t *testing.T) {
	reg := &fakeRegistry{}
	r := newReporter(reg, &clock{time.Unix(1_800_000_000, 0)})
	r.endedPerScan = 1
	old := ended(100)
	_ = r.Report(context.Background(), append(rows("busy", "busy"), old...))
	if got := reg.take(); len(got) != 3 {
		t.Fatalf("the first report sent %d calls, not the machine and the live rows: %+v", len(got), got)
	}
	// One live session ends, and one that began since the first scan has ended too.
	done := rows("busy", "busy")[1]
	done.Live, done.PID, done.ProcStart, done.Status = false, 0, "", ""
	short := discover.Row{SessionID: "ffffffff-0000-4000-8000-000000000000", ConfigDir: "/c"}
	_ = r.Report(context.Background(), append(append(rows("busy"), old...), done, short))
	got := reg.take()
	if len(got) != 2 || got[0].session != done.SessionID || got[1].session != short.SessionID {
		t.Fatalf("got %+v, want the two sessions that ended", got)
	}
	// One of the backlog that runs again, and ends, is news both times.
	old[40].Live, old[40].PID = true, 7
	_ = r.Report(context.Background(), old)
	old[40].Live, old[40].PID = false, 0
	_ = r.Report(context.Background(), old)
	if got := reg.take(); len(got) != 2 || got[0].session != old[40].SessionID || got[1].session != old[40].SessionID {
		t.Fatalf("got %+v, want the session that ran again", got)
	}
}

// The backlog goes the newest first, until a scan is due.
func TestTheBacklogGoesNewestFirstUntilAScanIsDue(t *testing.T) {
	reg := &fakeRegistry{}
	r := newReporter(reg, &clock{time.Unix(1_800_000_000, 0)})
	old := ended(4)
	r.NewestFirst(map[string]time.Time{old[1].SessionID: time.Unix(20, 0), old[2].SessionID: time.Unix(30, 0),
		old[3].SessionID: time.Unix(10, 0)})
	_ = r.Report(context.Background(), old)
	reg.take()
	asked := 0
	due := func() bool { asked++; return asked > 3 }
	if sent, failed := r.Backlog(context.Background(), due); sent != 3 || failed != 0 || !r.Waiting() {
		t.Fatalf("%d sent, %d failed", sent, failed)
	}
	got := reg.take()
	if len(got) != 3 || got[0].session != old[2].SessionID || got[1].session != old[1].SessionID || got[2].session != old[3].SessionID {
		t.Fatalf("got %+v", got)
	}
	_ = report(r, old)
	if got := reg.take(); len(got) != 1 || got[0].session != old[0].SessionID || r.Waiting() {
		t.Fatalf("got %+v, want the last one", got)
	}
}

// A core with no registry route ends the backlog's turn: the rows wait for a next scan.
func TestAMissingRouteEndsTheBacklogsTurn(t *testing.T) {
	reg := &fakeRegistry{sessionErr: []error{registry.ErrRouteMissing}}
	r := newReporter(reg, &clock{time.Unix(1_800_000_000, 0)})
	_ = report(r, ended(3))
	if got := reg.take(); len(got) != 2 {
		t.Fatalf("got %+v, want the machine and one row", got)
	}
	_ = report(r, ended(3))
	if got := reg.take(); len(got) != 3 {
		t.Fatalf("got %+v, want every row again", got)
	}
}

// Sessions counts the live rows only; the ended ones are counted apart (#8612).
func TestResultCountsLiveAndEndedApart(t *testing.T) {
	r := newReporter(&fakeRegistry{}, &clock{time.Unix(1_800_000_000, 0)})
	_ = r.Report(context.Background(), append(rows("busy"), ended(3)...))
	if r.Last.Sessions != 1 || r.Last.Ended != 3 {
		t.Fatalf("got %+v, want 1 live and 3 ended", r.Last)
	}
}

func TestARefusedRowWaitsUntilItChanges(t *testing.T) {
	refused := &registry.ProblemError{Status: 422, Detail: "String should have at most 40 characters"}
	reg := &fakeRegistry{sessionErr: []error{refused}}
	c := &clock{time.Unix(1_800_000_000, 0)}
	r := newReporter(reg, c)
	var logged []string
	r.logRefused = func(session string, reason error) {
		if !errors.Is(reason, refused) {
			t.Errorf("logged %v, want the 422", reason)
		}
		logged = append(logged, session)
	}
	id := rows("busy")[0].SessionID

	if err := r.Report(context.Background(), rows("busy")); !errors.Is(err, refused) {
		t.Fatalf("the refusal was not reported: %v", err)
	}
	reg.take()
	// The same row, at each scan and past the refresh: never sent again, logged once.
	for _, step := range []time.Duration{10 * time.Second, 10 * time.Second, 6 * time.Minute} {
		c.t = c.t.Add(step)
		if err := r.Report(context.Background(), rows("busy")); err != nil {
			t.Fatal(err)
		}
		for _, got := range reg.take() {
			if got.kind == "session" {
				t.Fatalf("the refused row was sent again after %v", step)
			}
		}
	}
	if len(logged) != 1 || logged[0] != id {
		t.Fatalf("logged %v, want %s once", logged, id)
	}
	// The row changes: it is sent, and once sent it is no longer held back.
	c.t = c.t.Add(10 * time.Second)
	if err := r.Report(context.Background(), rows("idle")); err != nil {
		t.Fatal(err)
	}
	if got := reg.take(); len(got) != 1 || got[0].status != "idle" {
		t.Fatalf("the changed row: %+v", got)
	}
	if len(r.refused) != 0 {
		t.Fatalf("still held back: %+v", r.refused)
	}
}

func TestARefusedSessionThatGoesIsForgotten(t *testing.T) {
	reg := &fakeRegistry{sessionErr: []error{&registry.ProblemError{Status: 422}}}
	c := &clock{time.Unix(1_800_000_000, 0)}
	r := newReporter(reg, c)
	r.logRefused = func(string, error) {}
	_ = r.Report(context.Background(), rows("busy"))
	_ = r.Report(context.Background(), nil)
	if len(r.refused) != 0 {
		t.Fatalf("a gone session is still held back: %+v", r.refused)
	}
	reg.take()
	_ = r.Report(context.Background(), rows("busy"))
	if got := reg.take(); len(got) != 1 || got[0].kind != "session" {
		t.Fatalf("the session that came back: %+v", got)
	}
}

// Sent names only the sessions core took a row of: a row core refused is not sent.
func TestSentNamesTheRowsCoreTook(t *testing.T) {
	reg := &fakeRegistry{sessionErr: []error{nil, &registry.ProblemError{Status: 422}}}
	r := newReporter(reg, &clock{time.Unix(1_800_000_000, 0)})
	r.logRefused = func(string, error) {}
	got := rows("busy", "idle")
	_ = r.Report(context.Background(), got)
	if !r.Sent(got[0].SessionID) {
		t.Error("a row core took is not sent")
	}
	if r.Sent(got[1].SessionID) {
		t.Error("a row core refused is sent")
	}
	// A session that leaves the scan stays sent: core keeps its row.
	_ = r.Report(context.Background(), nil)
	if !r.Sent(got[0].SessionID) {
		t.Error("a session that left the scan is no longer sent")
	}
}

// oldCore answers PutSession as a core without the tmux_pane field does (crud.ParseBody's
// "Extra inputs are not permitted"), until it learns the field.
type oldCore struct {
	fakeRegistry
	knowsPane bool
	panes     []string // the tmux_pane of each row core took
}

func (o *oldCore) PutSession(_ context.Context, _ string, r discover.Row) error {
	o.calls = append(o.calls, call{kind: "session", session: r.SessionID, status: r.Status})
	if r.TmuxPane != "" && !o.knowsPane {
		return &registry.ProblemError{Status: 422, Detail: "the request did not match the expected shape",
			Issues: []registry.Issue{{Loc: []string{"body", "tmux_pane"}, Msg: "Extra inputs are not permitted"}}}
	}
	o.panes = append(o.panes, r.TmuxPane)
	return nil
}

// fleetd may start before core knows tmux_pane (#9413): the row goes without it, none is held
// back, and the field is tried again once the machine is sent again at the refresh.
func TestARowGoesWithoutTmuxPaneToACoreThatLacksIt(t *testing.T) {
	core := &oldCore{}
	c := &clock{time.Unix(1_800_000_000, 0)}
	r := New(core, discover.Machine{ID: "m"}, 5*time.Minute)
	r.now = c.now
	r.logRefused = func(session string, reason error) { t.Errorf("refused %s: %v", session, reason) }
	in := rows("busy", "idle")
	in[0].TmuxPane = "%4"

	if err := r.Report(context.Background(), in); err != nil {
		t.Fatal(err)
	}
	if len(r.refused) != 0 || !r.Sent(in[0].SessionID) || !r.Sent(in[1].SessionID) {
		t.Fatalf("held back: %+v", r.refused)
	}
	if fmt.Sprint(core.panes) != "[ ]" {
		t.Fatalf("core took panes %q", core.panes)
	}
	// The next scan sends nothing more and is not refused again.
	core.take()
	c.t = c.t.Add(10 * time.Second)
	if err := r.Report(context.Background(), in); err != nil {
		t.Fatal(err)
	}
	if got := core.take(); len(got) != 0 {
		t.Fatalf("sent again: %+v", got)
	}
	// Core is updated; at the refresh fleetd sends the pane again.
	core.knowsPane = true
	core.panes = nil
	c.t = c.t.Add(6 * time.Minute)
	if err := r.Report(context.Background(), in); err != nil {
		t.Fatal(err)
	}
	if fmt.Sprint(core.panes) != "[%4 ]" {
		t.Fatalf("after the refresh core took panes %q", core.panes)
	}
}

// machines records the machine PUTs, and refuses an address as a core without the field does.
type machines struct {
	fakeRegistry
	knowsAddress bool
	addresses    []string
}

func (m *machines) PutMachine(_ context.Context, sent discover.Machine) error {
	m.addresses = append(m.addresses, sent.Address)
	if sent.Address != "" && !m.knowsAddress {
		return &registry.ProblemError{Status: 422,
			Issues: []registry.Issue{{Loc: []string{"body", "address"}, Msg: "Extra inputs are not permitted"}}}
	}
	return nil
}

// The machine goes with the address it has now (#11900), and without it to a core that lacks the field.
func TestTheMachineGoesWithItsAddress(t *testing.T) {
	core, c := &machines{}, &clock{time.Unix(1_800_000_000, 0)}
	r := New(core, discover.Machine{ID: "m"}, 5*time.Minute)
	r.now = c.now
	at := "10.0.0.7"
	r.Address = func(context.Context) string { return at }
	for range 3 {
		if err := r.Report(context.Background(), nil); err != nil {
			t.Fatal(err)
		}
		c.t = c.t.Add(6 * time.Minute)
		core.knowsAddress, at = true, "10.0.0.8"
	}
	if got := fmt.Sprint(core.addresses); got != "[10.0.0.7  10.0.0.8 10.0.0.8]" {
		t.Fatalf("sent the addresses %s", got)
	}
}

// Finding the address may wait on DNS, so it ends with the report.
func TestTheAddressIsReadInTheReportsContext(t *testing.T) {
	r := New(&machines{}, discover.Machine{ID: "m"}, 5*time.Minute)
	ctx, cancel := context.WithCancel(context.Background())
	asked := false
	r.Address = func(got context.Context) string {
		asked = true
		cancel()
		if got.Err() == nil {
			t.Error("the address goes on once the report is cancelled")
		}
		return ""
	}
	_ = r.Report(ctx, nil)
	if !asked {
		t.Fatal("the address was not read")
	}
}

// A row of the backlog that core refused is news once it changes: it does not wait its turn again.
func TestARefusedBacklogRowIsNewsOnceItChanges(t *testing.T) {
	reg := &fakeRegistry{sessionErr: []error{&registry.ProblemError{Status: 422}}}
	r := newReporter(reg, &clock{time.Unix(1_800_000_000, 0)})
	r.logRefused = func(string, error) {}
	r.endedPerScan = 1
	old := ended(3)
	_ = report(r, old)
	reg.take()
	old[0].Cwd = "/other"
	_ = r.Report(context.Background(), old)
	if got := reg.take(); len(got) != 1 || got[0].session != old[0].SessionID {
		t.Fatalf("got %+v, want the changed row", got)
	}
}
