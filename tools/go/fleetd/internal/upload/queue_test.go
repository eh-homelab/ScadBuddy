package upload

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/registry"
)

// restarted is an uploader as a run starts it, over the queue and the stats that dir holds.
func restarted(api API, dir string, settings func(context.Context) (registry.Settings, error)) *Uploader {
	u := New(api, "m", Options{ChunkMax: 16, Idle: time.Minute, QueueFile: filepath.Join(dir, "queue.db"),
		DoneFile: filepath.Join(dir, "done.json"), Settings: settings})
	u.sleep = noSleep
	return u
}

// queued is the paths an earlier run left in dir's queue.
func queued(dir string) []string {
	var out []string
	for k := range restarted(newCore(), dir, nil).queue {
		_, path, _ := strings.Cut(k, "\x00")
		out = append(out, path)
	}
	slices.Sort(out)
	return out
}

func same(t *testing.T, got []string, want ...string) {
	t.Helper()
	if !slices.Equal(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}

// While core is down each scan's files are queued on disk, an earlier time is kept across a restart, and
// what an earlier run sent is not queued. Once core answers they go, and the queue is empty.
func TestUnsentFilesWaitInAQueueAcrossARestart(t *testing.T) {
	core, state, dir := newCore(), t.TempDir(), t.TempDir()
	sent := file(t, dir, "uploads/sent.txt", "sent", false, time.Hour)
	u := restarted(core, state, nil)
	runOnce(u, []discover.File{sent})
	same(t, queued(state))

	core.readErr = errors.New("no route to host")
	first := file(t, dir, "uploads/first.txt", "first", false, time.Hour)
	u = restarted(core, state, nil)
	early := time.Now().Add(-time.Hour)
	u.now = func() time.Time { return early }
	runOnce(u, []discover.File{sent, first})
	same(t, queued(state), "uploads/first.txt")

	second := file(t, dir, "uploads/second.txt", "second", false, time.Hour)
	u = restarted(core, state, nil)
	runOnce(u, []discover.File{sent, first, second})
	same(t, queued(state), "uploads/first.txt", "uploads/second.txt")
	if got := restarted(core, state, nil).queue[queueKey(first.SessionID, first.Path)]; got != early.Unix() {
		t.Fatalf("queued at %d, want the first time %d", got, early.Unix())
	}

	core.readErr = nil
	begins := core.begins
	runOnce(restarted(core, state, nil), []discover.File{sent, first, second})
	if core.begins != begins+2 {
		t.Fatalf("begins %v", core.begun)
	}
	same(t, queued(state))
}

// A restart sends what an earlier run queued before it reads the states of every session's files.
func TestARestartSendsTheQueueFirst(t *testing.T) {
	core, state, dir := newCore(), t.TempDir(), t.TempDir()
	waits := file(t, dir, "uploads/waits.txt", "waits", false, time.Hour)
	core.readErr = errors.New("down")
	runOnce(restarted(core, state, nil), []discover.File{waits})
	core.readErr, core.reads = nil, nil

	u := restarted(core, state, nil)
	fresh := file(t, dir, "uploads/fresh.txt", "fresh", true, 0)
	u.opened = u.opened.Add(-time.Second) // fresh is queued after this run began
	for k := range u.queue {
		u.queue[k] = u.opened.Unix()
	}
	var before [][]string
	u.sent = func(discover.File) { before = append(before, slices.Clone(core.reads)) }
	pass(t, u, fresh, waits)
	same(t, core.begun, "uploads/waits.txt", "uploads/fresh.txt")
	same(t, before[0], session)
	if !slices.Contains(before[1], "") {
		t.Fatalf("reads before the second file: %v", before[1])
	}
}

// A file that a full scan lists no more leaves the queue, with a warning; one that core holds left it
// before. A scan from before the file was queued says nothing of it.
func TestAFileThatIsGoneLeavesTheQueue(t *testing.T) {
	buf := logs(t)
	core, state, dir := newCore(), t.TempDir(), t.TempDir()
	core.refuse = map[string]bool{"uploads/refused.txt": true}
	refused := file(t, dir, "uploads/refused.txt", "no", false, time.Hour)
	u := restarted(core, state, nil)
	pass(t, u, refused, file(t, dir, "uploads/a.txt", "a", false, time.Hour))
	if _, ok := u.queue[queueKey(refused.SessionID, refused.Path)]; !ok || len(u.queue) != 1 {
		t.Fatalf("queue %v", u.queue)
	}
	u.fullAt = time.Now().Add(-time.Hour)
	pass(t, u)
	if len(u.queue) != 1 {
		t.Fatal("an older scan took the file off the queue")
	}
	u.fullAt = time.Now().Add(time.Minute)
	pass(t, u)
	if len(u.queue) != 0 || strings.Count(buf.String(), "gone from this machine before") != 1 {
		t.Fatalf("queue %v, logs %q", u.queue, buf)
	}
}

// A swept session's files are not sent, so they do not wait.
func TestASweptSessionsFilesDoNotWait(t *testing.T) {
	core := &sweptCore{fakeCore: newCore(), swept: []string{session}}
	u := restarted(core, t.TempDir(), nil)
	pass(t, u, file(t, t.TempDir(), "uploads/a.txt", "a", false, time.Hour))
	if len(u.queue) != 0 || core.begins != 0 {
		t.Fatalf("queue %v, %d begins", u.queue, core.begins)
	}
}

// A queue that does not parse is made again from the scans.
func TestABrokenQueueIsMadeAgain(t *testing.T) {
	logs(t)
	state := t.TempDir()
	if err := os.WriteFile(filepath.Join(state, "queue.json"), []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	core := newCore()
	core.readErr = errors.New("down")
	runOnce(restarted(core, state, nil), []discover.File{file(t, t.TempDir(), "uploads/a.txt", "a", true, 0)})
	same(t, queued(state), "uploads/a.txt")
}

// Uploads that are off, because core does not answer, does not serve the setting or has it off, start by
// themselves once it reads as on; the files wait in the queue. The setting is read once a settingEvery,
// and each reason is logged once.
func TestUploadsStartOnceTheSettingIsOn(t *testing.T) {
	buf := logs(t)
	core, state := newCore(), t.TempDir()
	var calls int
	down := func() (registry.Settings, error) { return registry.Settings{}, &registry.ProblemError{Status: 503} }
	missing := func() (registry.Settings, error) { return registry.Settings{}, registry.ErrRouteMissing }
	u := restarted(core, state, settings(&calls, down, missing, off, off, on))
	at := time.Unix(1_800_000_000, 0)
	u.now = func() time.Time { return at }
	files := []discover.File{file(t, t.TempDir(), "uploads/a.txt", "a", true, 0)}
	for i := range 4 {
		runOnce(u, files, files)
		if calls != i+1 || core.begins != 0 {
			t.Fatalf("round %d: %d reads, %d begins", i, calls, core.begins)
		}
		same(t, queued(state), "uploads/a.txt")
		at = at.Add(settingEvery)
	}
	runOnce(u, files)
	if core.begins != 1 || strings.Count(buf.String(), "uploads are off") != 3 || strings.Count(buf.String(), "uploads are on") != 1 {
		t.Fatalf("%d begins, logs %q", core.begins, buf)
	}
	same(t, queued(state))
}

// Core's 409 uploads-off during a run stops the uploads at once and is not tried again in a loop. They go
// on once the setting reads as on again, with no restart.
func TestUploadsGoOnAfterUploadsOff(t *testing.T) {
	buf := logs(t)
	core, state, dir := newCore(), t.TempDir(), t.TempDir()
	var calls int
	u := restarted(core, state, settings(&calls, on, off, on))
	at := time.Unix(1_800_000_000, 0)
	u.now = func() time.Time { return at }
	files := []discover.File{file(t, dir, "transcript.jsonl", "{\"a\":1}\n", true, 0), file(t, dir, "scratchpad/b.txt", "b", true, 0)}
	core.off = true
	runOnce(u, files, files, files)
	if core.begins != 1 || calls != 1 || strings.Count(buf.String(), "uploads-off") != 1 {
		t.Fatalf("%d begins, %d reads, logs %q", core.begins, calls, buf)
	}
	same(t, queued(state), "scratchpad/b.txt", "transcript.jsonl")
	at = at.Add(settingEvery)
	runOnce(u, files)
	core.off = false
	at = at.Add(settingEvery)
	runOnce(u, files)
	if calls != 3 || len(core.states) != 2 {
		t.Fatalf("%d reads, core holds %d files", calls, len(core.states))
	}
	same(t, queued(state))
}

// A paste keeps its place in the queue when the session it is listed under changes, and leaves it once
// core's retention swept the session that core holds it under.
func TestAPasteIsQueuedByItsPath(t *testing.T) {
	buf := logs(t)
	u := restarted(newCore(), t.TempDir(), nil)
	at := time.Unix(1_800_000_000, 0)
	u.now = func() time.Time { return at }
	paste := of(file(t, t.TempDir(), "paste-cache/x.txt", "x", false, 0), sessionB)
	paste.Sessions = []string{sessionB}
	u.enqueue([]discover.File{paste})
	at = at.Add(time.Hour)
	u.fullAt = at
	paste.SessionID, paste.Sessions = session, []string{session, sessionB}
	u.enqueue([]discover.File{paste})
	if since := u.queue[queueKey(paste.SessionID, paste.Path)]; len(u.queue) != 1 || since != 1_800_000_000 || strings.Contains(buf.String(), "were gone") {
		t.Fatalf("queue %v, logs %q", u.queue, buf)
	}
	u.loaded, u.swept = true, map[string]bool{sessionB: true}
	u.states = map[string]coreState{key(sessionB, paste.Path): {}}
	u.enqueue([]discover.File{paste})
	if len(u.queue) != 0 {
		t.Fatalf("queue %v", u.queue)
	}
}

// A paste leaves the queue as soon as core holds it, also one that an earlier fleetd queued under a
// session.
func TestASentPasteLeavesTheQueue(t *testing.T) {
	logs(t)
	state := t.TempDir()
	if err := os.WriteFile(filepath.Join(state, "queue.json"),
		[]byte(`{"sessions":{"`+sessionB+`":{"paste-cache/x.txt":5}}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	u := restarted(newCore(), state, nil)
	paste := of(file(t, t.TempDir(), "paste-cache/x.txt", "x", true, 0), session)
	paste.Sessions = []string{session, sessionB}
	if since := u.queue[queueKey(session, paste.Path)]; len(u.queue) != 1 || since != 5 {
		t.Fatalf("queue %v", u.queue)
	}
	// As at the end of its upload, before another scan.
	u.markDone(key(session, paste.Path), stampOfFile(paste))
	if len(u.queue) != 0 {
		t.Fatalf("queue %v", u.queue)
	}
	u.flush()
	same(t, queued(state))
}

// A file that core would not take leaves the queue, and is not told as gone: it is still there.
func TestAFileThatGrewTooLargeIsNotToldAsGone(t *testing.T) {
	buf := logs(t)
	u := restarted(newCore(), t.TempDir(), nil)
	at := time.Unix(1_800_000_000, 0)
	u.now = func() time.Time { return at }
	f := file(t, t.TempDir(), "uploads/a.bin", "a", true, 0)
	u.enqueue([]discover.File{f})
	at = at.Add(time.Hour)
	u.fullAt, f.Size = at, discover.DefaultFileMax+1
	u.enqueue([]discover.File{f})
	if len(u.queue) != 0 || strings.Contains(buf.String(), "were gone") {
		t.Fatalf("queue %v, logs %q", u.queue, buf)
	}
}

// A pass writes the queue at most once a flushEvery, and what is left at its end.
func TestAPassWritesTheQueueInBatches(t *testing.T) {
	logs(t)
	state := t.TempDir()
	u := restarted(newCore(), state, nil)
	at := time.Unix(1_800_000_000, 0)
	u.now = func() time.Time { return at }
	dir := t.TempDir()
	a, b := file(t, dir, "uploads/a.txt", "a", true, 0), file(t, dir, "uploads/b.txt", "b", true, 0)
	u.enqueue([]discover.File{a, b})
	u.markDone(key(a.SessionID, a.Path), stampOfFile(a))
	if len(u.changed) != 1 || len(u.queue) != 1 {
		t.Fatalf("changed %v, queue %v", u.changed, u.queue)
	}
	at = at.Add(flushEvery)
	u.markDone(key(b.SessionID, b.Path), stampOfFile(b))
	if len(u.changed) != 0 {
		t.Fatalf("changed %v", u.changed)
	}
	same(t, queued(state))
}
