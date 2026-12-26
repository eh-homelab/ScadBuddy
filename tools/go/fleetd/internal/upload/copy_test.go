package upload

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/registry"
)

// volatile is file, scanned under the tmp root dir.
func volatile(t *testing.T, dir, name, body string, live bool) discover.File {
	t.Helper()
	f := file(t, dir, name, body, live, 0)
	f.Root = dir
	return f
}

// copying is restarted with the tmp root dir, after core's setting was on.
func copying(api API, state, dir string, settings func(context.Context) (registry.Settings, error)) *Uploader {
	u := restarted(api, state, settings)
	u.o.CopyRoot = dir
	u.wants(true)
	return u
}

func gone(t *testing.T, f discover.File) {
	t.Helper()
	if err := os.Remove(f.Abs); err != nil {
		t.Fatal(err)
	}
}

func copies(u *Uploader) []string {
	var out []string
	for _, f := range u.copies {
		out = append(out, f.Path)
	}
	return out
}

func down(context.Context) (registry.Settings, error) {
	return registry.Settings{}, &registry.ProblemError{Status: 503}
}

// A tmp file that is deleted while core is down goes from its copy once core is back, after a restart
// too, and the copy is dropped. A file of another root has no copy, and leaves the queue.
func TestADeletedTmpFileGoesFromItsCopy(t *testing.T) {
	buf := logs(t)
	core, state, dir := newCore(), t.TempDir(), t.TempDir()
	scratch := volatile(t, dir, "scratchpad/a.txt", "kept", true)
	other := file(t, t.TempDir(), "uploads/b.txt", "b", true, 0)
	u := copying(core, state, dir, down)
	runOnce(u, []discover.File{scratch, other})
	same(t, copies(u), "scratchpad/a.txt")
	gone(t, scratch)
	gone(t, other)

	u = copying(core, state, dir, nil)
	u.o.Settings = nil
	scans := make(chan discover.Result, 1)
	scans <- discover.Result{FullAt: time.Now().Add(time.Minute)}
	close(scans)
	u.Run(context.Background(), scans)
	same(t, core.begun, "scratchpad/a.txt")
	if got := string(core.objects["up-"+sum([]byte("kept"))[:8]]); got != "kept" {
		t.Fatalf("core got %q", got)
	}
	same(t, copies(u))
	if u.copied != 0 || strings.Count(buf.String(), "gone from this machine before") != 1 {
		t.Fatalf("%d bytes of copies, logs %q", u.copied, buf)
	}
	same(t, queued(state))
	same(t, copies(restarted(core, state, nil)))
}

// A pass that fails because core is down keeps copies too, of the scans that come while Run waits as
// well, and a pass that core answers keeps none.
func TestAFailedPassKeepsCopies(t *testing.T) {
	logs(t)
	core, state, dir := newCore(), t.TempDir(), t.TempDir()
	a, b := volatile(t, dir, "scratchpad/a.txt", "a", true), volatile(t, dir, "tasks/b.txt", "b", true)
	core.readErr = errors.New("no route to host")
	u := copying(core, state, dir, nil)
	scans := make(chan discover.Result, 1)
	scans <- discover.Result{Files: []discover.File{a}}
	ctx, cancel := context.WithCancel(context.Background())
	pauses := 0
	u.sleep = func(ctx context.Context, d time.Duration) error {
		if d < 5*time.Second {
			return nil // a retry of the read
		}
		pauses++
		switch {
		case len(u.copies) == 2:
			cancel()
		case d == copyEvery: // in the middle of a wait, so rest takes it
			scans <- discover.Result{Files: []discover.File{a, b}}
		default:
			scans <- discover.Result{Files: []discover.File{a}}
		}
		return ctx.Err()
	}
	u.Run(ctx, scans)
	if len(u.copies) != 2 || pauses == 0 {
		t.Fatalf("copies %v after %d pauses", copies(u), pauses)
	}

	core.readErr = nil
	core.refuse = map[string]bool{"scratchpad/c.txt": true}
	u = copying(core, t.TempDir(), dir, nil)
	runOnce(u, []discover.File{a, volatile(t, dir, "scratchpad/c.txt", "c", true)})
	same(t, copies(u))
}

// While the setting is off no copy is kept, and those from when core was down are dropped.
func TestNoCopiesWhileTheSettingIsOff(t *testing.T) {
	logs(t)
	core, state, dir := newCore(), t.TempDir(), t.TempDir()
	a := volatile(t, dir, "scratchpad/a.txt", "a", true)
	var calls int
	u := copying(core, state, dir, settings(&calls, func() (registry.Settings, error) { return down(nil) }, off))
	at := time.Unix(1_800_000_000, 0)
	u.now = func() time.Time { return at }
	runOnce(u, []discover.File{a})
	same(t, copies(u), "scratchpad/a.txt")
	at = at.Add(settingEvery)
	runOnce(u, []discover.File{a}, []discover.File{a})
	same(t, copies(u))
	same(t, copies(restarted(core, state, nil)))
	same(t, queued(state), "scratchpad/a.txt")
}

// Until a run has read that the setting is on, and after one read that it is off, a run that cannot read it
// keeps no copy; after one that read it on, it does.
func TestCopiesNeedTheSettingLastReadOn(t *testing.T) {
	logs(t)
	core, state, dir := newCore(), t.TempDir(), t.TempDir()
	core.refuse = map[string]bool{"scratchpad/a.txt": true}
	a := volatile(t, dir, "scratchpad/a.txt", "a", true)
	run := func(setting func(context.Context) (registry.Settings, error)) []string {
		u := restarted(core, state, setting)
		u.o.CopyRoot = dir
		runOnce(u, []discover.File{a})
		defer u.Close()
		return copies(u)
	}
	var calls int
	same(t, run(down))
	same(t, run(settings(&calls, on)))
	same(t, run(down), "scratchpad/a.txt")
	same(t, run(settings(&calls, off)))
	same(t, run(down))
}

// A setting that the database did not take is written at the next read of it.
func TestTheSettingIsSavedOnceTheDatabaseTakesIt(t *testing.T) {
	logs(t)
	state := t.TempDir()
	u := copying(newCore(), state, t.TempDir(), down)
	exec := func(sql string) {
		t.Helper()
		if err := u.store.db.Exec(sql); err != nil {
			t.Fatal(err)
		}
	}
	saved := func() bool {
		t.Helper()
		on, err := u.store.uploadsOn()
		if err != nil {
			t.Fatal(err)
		}
		return on
	}
	exec("PRAGMA query_only=on")
	u.wants(false)
	if u.wanted || !saved() {
		t.Fatalf("wanted %v, saved %v", u.wanted, saved())
	}
	exec("PRAGMA query_only=off")
	u.wants(false)
	if saved() {
		t.Fatal("the database still says that uploads are on")
	}
}

// Once the setting is off, no file of the queue holds what a copy held.
func TestADroppedCopyLeavesNoBytes(t *testing.T) {
	logs(t)
	state, dir := t.TempDir(), t.TempDir()
	u := copying(newCore(), state, dir, down)
	files := []discover.File{volatile(t, dir, "scratchpad/a.txt", "SMALLSECRET", true),
		volatile(t, dir, "scratchpad/b.txt", strings.Repeat("LARGESECRET", 4<<10), true)}
	runOnce(u, files)
	held := func() (n int) {
		for _, name := range storeFiles(filepath.Join(state, "queue.db")) {
			b, err := os.ReadFile(name)
			if err != nil {
				t.Fatal(err)
			}
			n += strings.Count(string(b), "SMALLSECRET") + strings.Count(string(b), "LARGESECRET")
		}
		return n
	}
	if held() == 0 {
		t.Fatal("the queue holds no copy")
	}
	u.wants(false)
	if n := held(); n != 0 {
		t.Fatalf("the queue's files hold %d parts of the dropped copies", n)
	}
}

// A file that became a symlink after it was copied goes from its copy, as one that is gone: what the link
// names is not read.
func TestAFileThatBecameASymlinkGoesFromItsCopy(t *testing.T) {
	logs(t)
	core, state, dir := newCore(), t.TempDir(), t.TempDir()
	a := volatile(t, dir, "scratchpad/a.txt", "kept", true)
	runOnce(copying(core, state, dir, down), []discover.File{a})
	gone(t, a)
	if err := os.Symlink(file(t, t.TempDir(), "id", "secret", true, 0).Abs, a.Abs); err != nil {
		t.Fatal(err)
	}
	runOnce(copying(core, state, dir, nil), []discover.File{a})
	same(t, core.begun, "scratchpad/a.txt")
	if len(core.objects) != 1 || string(core.objects["up-"+sum([]byte("kept"))[:8]]) != "kept" {
		t.Fatalf("core got %q", core.objects)
	}
}

// A file over the cap, one that no longer fits the total, a transcript and a symlink have no copy; a file
// that changed has its copy made again.
func TestWhatIsCopied(t *testing.T) {
	buf := logs(t)
	dir := t.TempDir()
	u := copying(newCore(), t.TempDir(), dir, down)
	u.o.CopyMax, u.o.CopyTotal = 4, 6
	big := volatile(t, dir, "scratchpad/big.txt", "12345", true)
	lines := volatile(t, dir, "tasks/t.jsonl", "{}\n", true)
	link := volatile(t, dir, "scratchpad/link.txt", "x", true)
	gone(t, link)
	secret := file(t, t.TempDir(), "id", "k", true, 0)
	if err := os.Symlink(secret.Abs, link.Abs); err != nil {
		t.Fatal(err)
	}
	one := volatile(t, dir, "scratchpad/one.txt", "1234", true)
	runOnce(u, []discover.File{big, lines, link, one})
	same(t, copies(u), "scratchpad/one.txt")

	one = volatile(t, dir, "scratchpad/one.txt", "56", true)
	one.Ino++ // the scan's stat differs from the copy's
	ended := volatile(t, dir, "scratchpad/ended.txt", "abcd", false)
	more := volatile(t, dir, "scratchpad/more.txt", "z", false)
	more.ModTime = more.ModTime.Add(-time.Hour)
	runOnce(u, []discover.File{more, ended, one})
	if len(u.copies) != 2 || u.copied != 6 || strings.Count(buf.String(), "no more copies") != 1 {
		t.Fatalf("copies %v, %d bytes, logs %q", copies(u), u.copied, buf)
	}
	b, err := u.store.body(queueKey(one.SessionID, one.Path))
	if err != nil || string(b) != "56" {
		t.Fatalf("the copy is %q (%v)", b, err)
	}
}

// A copy that core refuses for good, or whose session core swept, is dropped.
func TestARefusedOrSweptCopyIsDropped(t *testing.T) {
	logs(t)
	for _, swept := range []bool{false, true} {
		fake, state, dir := newCore(), t.TempDir(), t.TempDir()
		a := volatile(t, dir, "scratchpad/a.txt", "a", false)
		runOnce(copying(fake, state, dir, down), []discover.File{a})
		gone(t, a)
		var api API = fake
		if swept {
			api = &sweptCore{fakeCore: fake, swept: []string{session}}
		} else {
			fake.refuse = map[string]bool{a.Path: true}
		}
		u := copying(api, state, dir, nil)
		same(t, copies(u), a.Path)
		runOnce(u, nil)
		same(t, copies(u))
	}
}

// The database and the files beside it are the user's own only.
func TestTheQueueIsPrivate(t *testing.T) {
	logs(t)
	state, dir := filepath.Join(t.TempDir(), "state"), t.TempDir()
	u := copying(newCore(), state, dir, down)
	runOnce(u, []discover.File{volatile(t, dir, "scratchpad/a.txt", "a", true)})
	for _, end := range []string{"", "-wal", "-shm"} {
		st, err := os.Stat(filepath.Join(state, "queue.db"+end))
		if err != nil || st.Mode() != 0o600 {
			t.Fatalf("queue.db%s: %v (%v)", end, st, err)
		}
	}
}

// The queue of an earlier fleetd is read once, with its times, and removed.
func TestTheJSONQueueIsImportedOnce(t *testing.T) {
	logs(t)
	state := t.TempDir()
	old := filepath.Join(state, "queue.json")
	if err := os.WriteFile(old, []byte(`{"sessions":{"s":{"uploads/a.txt":5}}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	restarted(newCore(), state, nil)
	if _, err := os.Stat(old); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("the JSON is still there: %v", err)
	}
	if u := restarted(newCore(), state, nil); len(u.queue) != 1 || u.queue[key("s", "uploads/a.txt")] != 5 {
		t.Fatalf("queue %v", u.queue)
	}
}

// A database that is damaged is made again, and leaves no file behind that could hold copies.
func TestADamagedQueueIsMadeAgain(t *testing.T) {
	buf := logs(t)
	core, state, dir := newCore(), t.TempDir(), t.TempDir()
	db := filepath.Join(state, "queue.db")
	if err := os.WriteFile(db, []byte(strings.Repeat("not a database ", 1000)), 0o600); err != nil {
		t.Fatal(err)
	}
	a, b := volatile(t, dir, "scratchpad/a.txt", "a", true), volatile(t, dir, "scratchpad/b.txt", "b", true)
	u := copying(core, state, dir, down)
	runOnce(u, []discover.File{a})
	same(t, queued(state), a.Path)
	if left, err := filepath.Glob(db + ".*"); err != nil || len(left) != 0 {
		t.Fatalf("left behind: %v, %v", left, err)
	}

	// A statement that fails during a run loses no copy.
	if err := u.store.db.Exec("ALTER TABLE files RENAME TO other"); err != nil {
		t.Fatal(err)
	}
	runOnce(u, []discover.File{a, b})
	if strings.Count(buf.String(), "is damaged") != 1 || len(u.copies) == 0 {
		t.Fatalf("copies %v, logs %q", copies(u), buf)
	}
	if body, err := u.store.body(queueKey(a.SessionID, a.Path)); err != nil || string(body) != "a" {
		t.Fatalf("the copy is %q, %v", body, err)
	}
	u.Close()

	// The next run finds that a table is missing, and makes them again.
	u = copying(core, state, dir, down)
	runOnce(u, []discover.File{a, b})
	same(t, queued(state), a.Path, b.Path)
	if len(u.copies) != 2 || strings.Count(buf.String(), "is damaged") != 2 {
		t.Fatalf("copies %v, logs %q", copies(u), buf)
	}
}

// While the database does not open, the queue that an earlier fleetd kept as JSON is used and stays.
func TestTheJSONQueueIsUsedWhenTheDatabaseDoesNotOpen(t *testing.T) {
	state := t.TempDir()
	old := filepath.Join(state, "queue.json")
	if err := os.WriteFile(old, []byte(`{"sessions":{"s":{"uploads/a.txt":5}}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(state, "queue.db"), 0o700); err != nil {
		t.Fatal(err)
	}
	u := restarted(newCore(), state, nil)
	if u.store != nil || u.queue[key("s", "uploads/a.txt")] != 5 {
		t.Fatalf("queue %v", u.queue)
	}
	if _, err := os.Stat(old); err != nil {
		t.Fatal(err)
	}
}

// A queue that cannot be opened stops nothing: the files go, with a warning.
func TestAQueueThatCannotBeOpenedStopsNothing(t *testing.T) {
	buf := logs(t)
	state := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(state, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	core := newCore()
	runOnce(restarted(core, state, nil), []discover.File{file(t, t.TempDir(), "uploads/a.txt", "a", true, 0)})
	if core.begins != 1 || !strings.Contains(buf.String(), "in memory only") {
		t.Fatalf("%d begins, logs %q", core.begins, buf)
	}
}
