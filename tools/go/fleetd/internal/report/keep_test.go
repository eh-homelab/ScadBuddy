package report

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
)

// A restart knows the sessions core took a row of, and sends their rows again all the same.
func TestKeepKnowsTheSessionsAcrossARestart(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state", "sessions-known.json")
	c := &clock{time.Unix(1_800_000_000, 0)}
	ctx := context.Background()
	list := rows("busy", "idle")
	list[1].Live = false // it had ended before the first scan: Backlog's
	never := func() bool { return false }

	first := newReporter(&fakeRegistry{}, c)
	first.Keep(path)
	if first.Sent(list[1].SessionID) {
		t.Fatal("a first run knows a session")
	}
	if err := first.Report(ctx, list); err != nil {
		t.Fatal(err)
	}
	first.Backlog(ctx, never)
	c.t = c.t.Add(saveEvery)
	if err := first.Report(ctx, list); err != nil {
		t.Fatal(err)
	}

	reg := &fakeRegistry{}
	again := newReporter(reg, c)
	again.Keep(path)
	if !again.Sent(list[0].SessionID) || !again.Sent(list[1].SessionID) {
		t.Fatal("the restart forgot a session")
	}
	if err := again.Report(ctx, list); err != nil {
		t.Fatal(err)
	}
	if sent, _ := again.Backlog(ctx, never); sent != 1 {
		t.Fatalf("%d rows of the backlog sent again, want 1", sent)
	}

	other := New(reg, discover.Machine{ID: "another"}, time.Minute)
	other.Keep(path)
	if other.Sent(list[0].SessionID) {
		t.Fatal("another machine's sessions count")
	}
	if err := os.WriteFile(path, []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	broken := newReporter(reg, c)
	broken.Keep(path)
	if broken.Sent(list[0].SessionID) {
		t.Fatal("a file that does not parse counts")
	}
}

// A session that left the machine is not kept.
func TestKeepDropsASessionThatIsGone(t *testing.T) {
	path := filepath.Join(t.TempDir(), "sessions-known.json")
	c := &clock{time.Unix(1_800_000_000, 0)}
	r := newReporter(&fakeRegistry{}, c)
	r.Keep(path)
	list := rows("busy", "idle")
	if err := r.Report(context.Background(), list); err != nil {
		t.Fatal(err)
	}
	c.t = c.t.Add(saveEvery)
	list[0].SessionID = "cccccccc-3333-4333-8333-333333333333"
	if err := r.Report(context.Background(), list); err != nil {
		t.Fatal(err)
	}
	again := newReporter(&fakeRegistry{}, c)
	again.Keep(path)
	if again.Sent(rows("busy")[0].SessionID) || !again.Sent(list[0].SessionID) || !again.Sent(list[1].SessionID) {
		t.Fatalf("kept %v", again.acked)
	}
}

// Report writes the file only when a session is new and saveEvery has passed; Save, at the end of a run,
// writes what is left.
func TestKeepIsWrittenWhenItChangedAndAtTheEnd(t *testing.T) {
	path := filepath.Join(t.TempDir(), "sessions-known.json")
	c := &clock{time.Unix(1_800_000_000, 0)}
	r := newReporter(&fakeRegistry{}, c)
	r.Keep(path)
	list := rows("busy", "idle")
	knows := func(session string) bool {
		again := newReporter(&fakeRegistry{}, c)
		again.Keep(path)
		return again.Sent(session)
	}
	report := func(rows []discover.Row) {
		t.Helper()
		if err := r.Report(context.Background(), rows); err != nil {
			t.Fatal(err)
		}
	}
	report(list[:1])
	c.t = c.t.Add(saveEvery / 2)
	report(list)
	if !knows(list[0].SessionID) || knows(list[1].SessionID) {
		t.Fatal("the second session was written within saveEvery, or the first was not")
	}
	r.Save()
	if !knows(list[1].SessionID) {
		t.Fatal("the end of the run did not write the second session")
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	c.t = c.t.Add(saveEvery)
	report(list)
	r.Save()
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("the file was written with nothing new: %v", err)
	}
}
