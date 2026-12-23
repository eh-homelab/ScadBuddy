package upload

import (
	"context"
	"maps"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
)

const (
	sessionC = "cccccccc-3333-4333-8333-333333333333"
	sessionD = "dddddddd-4444-4444-8444-444444444444"
)

func in(f discover.File, session string) discover.File { f.SessionID = session; return f }

// After a pass each file and session counts once, by what core holds, and an empty file nowhere.
func TestAPassSaysWhereTheFilesStand(t *testing.T) {
	core := newCore()
	u := newUploader(core)
	clocked(u, core)
	var live, ended Standing
	u.o.Stands = func(l, e Standing) { live, ended = l, e }
	u.o.Known = func(id string) bool { return id != sessionC }
	u.swept, u.sweptAt = map[string]bool{sessionD: true}, u.now()
	core.refuse = map[string]bool{"refused.txt": true}
	dir := t.TempDir()
	files := []discover.File{
		file(t, dir, "live.txt", "l", true, 0),
		in(file(t, dir, "sent.txt", "s", false, time.Hour), sessionB),
		in(file(t, dir, "refused.txt", "r", false, time.Hour), sessionB),
		in(file(t, dir, "empty.txt", "", false, time.Hour), sessionB),
		in(file(t, dir, "waits.txt", "w", false, time.Hour), sessionC),
		in(file(t, dir, "swept.txt", "d", false, time.Hour), sessionD),
	}
	if err := u.Pass(context.Background(), files); err != nil {
		t.Fatal(err)
	}
	same := func(name string, got, want map[State]int) {
		t.Helper()
		if !maps.Equal(got, want) {
			t.Errorf("%s = %v, want %v", name, got, want)
		}
	}
	same("live files", live.Files, map[State]int{Sent: 1})
	same("live sessions", live.Sessions, map[State]int{Sent: 1})
	same("ended files", ended.Files, map[State]int{Sent: 1, Refused: 1, Waiting: 1, Swept: 1})
	same("ended sessions", ended.Sessions, map[State]int{Refused: 1, Waiting: 1, Swept: 1})
}

// Each upload's end is told once, with its bytes; a file core has already is no upload, and a
// session core does not know yet no failure.
func TestEachUploadsEndIsTold(t *testing.T) {
	type end struct {
		live  bool
		bytes int64
		ok    bool
	}
	core := newCore()
	u := newUploader(core)
	var got []end
	u.o.Wrote = func(live bool, bytes int64, ok bool) { got = append(got, end{live, bytes, ok}) }
	dir := t.TempDir()
	pass := func(f discover.File) {
		t.Helper()
		got = nil
		_ = u.Pass(context.Background(), []discover.File{f})
	}
	expect := func(what string, want ...end) {
		t.Helper()
		if len(got) != len(want) || len(got) == 1 && got[0] != want[0] {
			t.Errorf("%s: told %v, want %v", what, got, want)
		}
	}
	a := file(t, dir, "a.txt", "abc", true, 0)
	pass(a)
	expect("a live file", end{true, 3, true})
	delete(u.done, key(session, "a.txt"))
	delete(u.states, key(session, "a.txt"))
	pass(a)
	expect("a file core has already")
	core.fails = attempts
	pass(file(t, dir, "b.txt", "b", false, time.Hour))
	expect("an overloaded core", end{false, 1, false})
	core.fails = 0
	u.calm = time.Time{}
	core.unknown = true
	pass(file(t, dir, "c.txt", "c", false, time.Hour))
	expect("a session core does not know")
}
