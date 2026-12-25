package upload

import (
	"context"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/registry"
)

// sweptCore is fakeCore with core's list of the sessions its retention swept (#9617).
type sweptCore struct {
	*fakeCore
	swept []string
	err   error
	reads int
}

func (c *sweptCore) SweptSessions(_ context.Context, _, after string, limit int) ([]string, bool, error) {
	c.reads++
	if c.err != nil {
		return nil, false, c.err
	}
	var out []string
	for _, id := range c.swept {
		if id > after {
			out = append(out, id)
		}
	}
	if len(out) > limit {
		return out[:limit], true, nil
	}
	return out, false, nil
}

// An ended session core's retention swept is not sent again; a live one is, and the list is
// read again only after sweptEvery.
func TestASweptEndedSessionIsNotSentAgain(t *testing.T) {
	core := &sweptCore{fakeCore: newCore(), swept: []string{session}}
	u := New(core, "m", Options{ChunkMax: 16, Idle: time.Minute})
	at := time.Unix(1_800_000_000, 0)
	u.now = func() time.Time { return at }
	u.sleep = func(context.Context, time.Duration) error { return nil }
	dir := t.TempDir()
	ended := file(t, dir, "uploads/a.txt", "a", false, time.Hour)
	if err := u.Pass(context.Background(), []discover.File{ended}); err != nil {
		t.Fatal(err)
	}
	if core.begins != 0 {
		t.Fatalf("%d begins for a swept ended session", core.begins)
	}
	live := file(t, dir, "uploads/b.txt", "b", true, 0)
	if err := u.Pass(context.Background(), []discover.File{ended, live}); err != nil {
		t.Fatal(err)
	}
	if core.begins != 1 || core.begun[0] != "uploads/b.txt" {
		t.Fatalf("begins %v, want only the live file", core.begun)
	}
	if core.reads != 1 {
		t.Fatalf("the swept sessions were read %d times within sweptEvery", core.reads)
	}
	// Core lists the session no more (it was uploaded since): the next read sends its file.
	core.swept = nil
	at = at.Add(sweptEvery)
	if err := u.Pass(context.Background(), []discover.File{ended, live}); err != nil {
		t.Fatal(err)
	}
	if core.reads != 2 || core.begins != 2 || core.begun[1] != "uploads/a.txt" {
		t.Fatalf("reads %d, begins %v", core.reads, core.begun)
	}
}

// A session fleetd sent, whose uploads core then deleted, is sent whole again once core lists it no
// more: fleetd does not take what it sent before the sweep as still there.
func TestASweptSessionIsSentAgainOnceItIsOffTheList(t *testing.T) {
	core := &sweptCore{fakeCore: newCore()}
	u := New(core, "m", Options{ChunkMax: 16, Idle: time.Minute})
	at := time.Unix(1_800_000_000, 0)
	u.now = func() time.Time { return at }
	u.sleep = func(context.Context, time.Duration) error { return nil }
	dir := t.TempDir()
	files := []discover.File{file(t, dir, "uploads/a.txt", "a", false, time.Hour), file(t, dir, "transcript.jsonl", "{}\n", false, time.Hour)}
	for i, swept := range [][]string{nil, {session}, nil} {
		core.swept = swept
		if i == 1 {
			core.lose("uploads/a.txt", "transcript.jsonl")
		}
		if err := u.Pass(context.Background(), files); err != nil {
			t.Fatal(err)
		}
		if want := []int{2, 2, 4}[i]; core.begins != want {
			t.Fatalf("pass %d: %d begins (%v), want %d", i, core.begins, core.begun, want)
		}
		at = at.Add(sweptEvery)
	}
	if got := string(core.transcript("transcript.jsonl", 0)); got != "{}\n" {
		t.Fatalf("core holds %q", got)
	}
}

// A core that does not serve the list has no swept session; a failed read keeps the last list.
func TestTheSweptListIsOptional(t *testing.T) {
	core := &sweptCore{fakeCore: newCore(), err: registry.ErrRouteMissing}
	u := newUploader(core.fakeCore)
	u.api = core
	dir := t.TempDir()
	ended := file(t, dir, "uploads/a.txt", "a", false, time.Hour)
	if err := u.Pass(context.Background(), []discover.File{ended}); err != nil {
		t.Fatal(err)
	}
	if core.begins != 1 {
		t.Fatalf("%d begins with no swept list", core.begins)
	}

	core2 := &sweptCore{fakeCore: newCore(), swept: []string{session}}
	u2 := newUploader(core2.fakeCore)
	u2.api = core2
	at := time.Unix(1_800_000_000, 0)
	u2.now = func() time.Time { return at }
	if err := u2.Pass(context.Background(), []discover.File{ended}); err != nil {
		t.Fatal(err)
	}
	core2.err = &registry.ProblemError{Status: 400, Reason: "bad"}
	at = at.Add(sweptEvery)
	if err := u2.Pass(context.Background(), []discover.File{ended}); err != nil {
		t.Fatal(err)
	}
	if core2.begins != 0 {
		t.Fatalf("a failed read dropped the swept list: %d begins", core2.begins)
	}
}

// A session that runs again after its sweep has files in core since. When fleetd first reads that it was
// swept, core's states of it are read again, so a paste core holds under it is not sent under another (#11452).
func TestAPasteHeldUnderASweptSessionKeepsItsPlace(t *testing.T) {
	core := &sweptCore{fakeCore: newCore()}
	u := New(core, "m", Options{ChunkMax: 16, Idle: time.Minute})
	at := time.Unix(1_800_000_000, 0)
	u.now = func() time.Time { return at }
	u.sleep = noSleep
	paste := of(file(t, t.TempDir(), "paste-cache/x.txt", "x", true, 0), sessionB)
	paste.Sessions = []string{sessionB}
	pass(t, u, paste)
	core.swept = []string{sessionB}
	at = at.Add(sweptEvery)
	paste.SessionID, paste.Sessions = session, []string{session, sessionB}
	pass(t, u, paste)
	if core.begins != 1 || core.states["paste-cache/x.txt"].SessionID != sessionB {
		t.Fatalf("%d begins, the paste is under %s", core.begins, core.states["paste-cache/x.txt"].SessionID)
	}
}
