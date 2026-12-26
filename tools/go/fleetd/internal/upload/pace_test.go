package upload

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/registry"
)

const sessionB = "bbbbbbbb-2222-4222-8222-222222222222"

// clocked gives u and core one clock that each sleep moves, and answers it and the sleeps.
func clocked(u *Uploader, core *fakeCore) (*time.Time, *[]time.Duration) {
	at := time.Unix(1_800_000_000, 0)
	var slept []time.Duration
	core.clock = &at
	u.now = func() time.Time { return at }
	u.sleep = func(_ context.Context, d time.Duration) error {
		slept = append(slept, d)
		at = at.Add(d)
		return nil
	}
	return &at, &slept
}

func longest(ds []time.Duration) time.Duration {
	if len(ds) == 0 {
		return 0
	}
	return slices.Max(ds)
}

// A slow answer from core holds the next backfill write back by slowFactor times its
// latency; a live session's write does not wait (#9108).
func TestASlowCoreHoldsTheBackfillBack(t *testing.T) {
	core := newCore()
	u := newUploader(core)
	_, slept := clocked(u, core)
	core.slow = 2 * time.Second
	u.o.BackfillTurn = time.Hour
	dir := t.TempDir()
	a := file(t, dir, "a.txt", "a", false, time.Hour)
	b := file(t, dir, "b.txt", "b", false, time.Hour)
	if err := u.Pass(context.Background(), []discover.File{a, b}); err != nil {
		t.Fatal(err)
	}
	if len(core.states) != 2 {
		t.Fatalf("core holds %d files", len(core.states))
	}
	if got := longest(*slept); got < slowFactor*core.slow {
		t.Fatalf("the backfill waited at most %v after 2 s answers, want %v", got, slowFactor*core.slow)
	}
	*slept = nil
	live := file(t, dir, "live.txt", "l", true, 0)
	if err := u.Pass(context.Background(), []discover.File{live}); err != nil {
		t.Fatal(err)
	}
	if len(*slept) != 0 {
		t.Fatalf("a live write waited %v", *slept)
	}
}

// An overloaded core (a 5xx or a 429) stops the backfill, with no retry in place, until
// its Retry-After has passed (#9108).
func TestAnOverloadedCoreStopsTheBackfillForItsRetryAfter(t *testing.T) {
	core := newCore()
	u := newUploader(core)
	at, _ := clocked(u, core)
	u.o.BackfillTurn = time.Minute
	core.beginFails, core.failStatus, core.retryAfter = 1, 429, 2*time.Minute
	dir := t.TempDir()
	a := file(t, dir, "a.txt", "a", false, time.Hour)
	b := file(t, dir, "b.txt", "b", false, time.Hour)
	_ = u.Pass(context.Background(), []discover.File{a, b})
	if core.begins != 1 {
		t.Fatalf("%d begins after a 429, want 1", core.begins)
	}
	_ = u.Pass(context.Background(), []discover.File{a, b})
	if core.begins != 1 {
		t.Fatalf("%d begins before the Retry-After passed, want 1", core.begins)
	}
	*at = at.Add(2 * time.Minute)
	_ = u.Pass(context.Background(), []discover.File{a, b})
	if len(core.states) != 2 {
		t.Fatalf("core holds %d files after the Retry-After", len(core.states))
	}
}

// A live file's write is tried again in place, after the answer's Retry-After, up to
// liveRetryAfterMax (#9108).
func TestALiveRetryWaitsForRetryAfter(t *testing.T) {
	for _, tc := range []struct{ retryAfter, want time.Duration }{
		{7 * time.Second, 7 * time.Second},
		{time.Hour, liveRetryAfterMax},
	} {
		core := newCore()
		u := newUploader(core)
		_, slept := clocked(u, core)
		core.fails, core.retryAfter = 1, tc.retryAfter
		live := file(t, t.TempDir(), "live.txt", "l", true, 0)
		if err := u.Pass(context.Background(), []discover.File{live}); err != nil {
			t.Fatal(err)
		}
		if len(core.states) != 1 || core.states["live.txt"].FileSHA256 == nil {
			t.Fatalf("Retry-After %v: not committed", tc.retryAfter)
		}
		if !slices.Equal(*slept, []time.Duration{tc.want}) {
			t.Errorf("Retry-After %v: slept %v, want [%v]", tc.retryAfter, *slept, tc.want)
		}
	}
}

// The backfill commits at most Options.CommitsPerMinute; a live commit is not held (#9108).
func TestBackfillCommitsAreCapped(t *testing.T) {
	core := newCore()
	u := New(core, "m", Options{ChunkMax: 16, Idle: time.Minute, BackfillTurn: time.Hour, CommitsPerMinute: 12})
	_, slept := clocked(u, core)
	dir := t.TempDir()
	var list []discover.File
	for _, n := range []string{"a.txt", "b.txt", "c.txt"} {
		list = append(list, file(t, dir, n, n, false, time.Hour))
	}
	if err := u.Pass(context.Background(), list); err != nil {
		t.Fatal(err)
	}
	if len(core.commits) != 3 {
		t.Fatalf("%d commits", len(core.commits))
	}
	for i := 1; i < len(core.commits); i++ {
		if gap := core.commits[i].Sub(core.commits[i-1]); gap < 5*time.Second {
			t.Errorf("commit %d came %v after the one before, want 5 s", i, gap)
		}
	}
	*slept = nil
	live := file(t, dir, "live.txt", "l", true, 0)
	_ = u.Pass(context.Background(), append(list, live))
	if len(core.commits) != 4 || len(*slept) != 0 {
		t.Fatalf("a live commit after the backfill: %d commits, slept %v", len(core.commits), *slept)
	}
}

// What the uploader keeps of a file or a session that is no longer listed is dropped (#8730).
func TestStateOfGoneFilesIsDropped(t *testing.T) {
	core := newCore()
	u := newUploader(core)
	dir := t.TempDir()
	a := file(t, dir, "a.txt", "a", true, 0)
	b := file(t, dir, "b.txt", "b", true, 0)
	b.SessionID = sessionB
	if err := u.Pass(context.Background(), []discover.File{a, b}); err != nil {
		t.Fatal(err)
	}
	kb := key(sessionB, "b.txt")
	if _, ok := u.done[kb]; !ok {
		t.Fatalf("b is not done: %v", u.done)
	}
	u.unknown[sessionB] = u.now()
	u.refused[kb] = u.now()
	u.refusedLive[kb] = stamp{}
	if err := u.Pass(context.Background(), []discover.File{a}); err != nil {
		t.Fatal(err)
	}
	_, inStates := u.states[kb]
	_, inDone := u.done[kb]
	_, inUnknown := u.unknown[sessionB]
	_, inRefused := u.refused[kb]
	_, inRefusedLive := u.refusedLive[kb]
	if inStates || inDone || inUnknown || inRefused || inRefusedLive || u.held[sessionB] {
		t.Fatalf("b is kept: states %v done %v unknown %v refused %v refusedLive %v held %v",
			inStates, inDone, inUnknown, inRefused, inRefusedLive, u.held[sessionB])
	}
	if _, ok := u.done[key(session, "a.txt")]; !ok {
		t.Fatal("a was dropped")
	}
}

// rewrite gives path other bytes of the same size and keeps its mtime and inode.
func rewrite(t *testing.T, path, body string) {
	t.Helper()
	st, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, st.ModTime(), st.ModTime()); err != nil {
		t.Fatal(err)
	}
}

// After a restart, a file whose stat is what the last run saved, and whose state in core is
// what it was then, is not read again; one whose state in core moved is (#8730).
func TestARestartSeedsDoneFromCoresOffsets(t *testing.T) {
	core := newCore()
	dir := t.TempDir()
	o := Options{ChunkMax: 16, Idle: time.Minute, DoneFile: filepath.Join(t.TempDir(), "state", "uploads-done.json")}
	tr := file(t, dir, "transcript.jsonl", "{\"a\":1}\n", false, time.Hour)
	nf := file(t, dir, "notes.txt", "one", false, time.Hour)
	u := New(core, "m", o)
	u.sleep = noSleep
	runOnce(u, []discover.File{tr, nf})
	if len(core.states) != 2 {
		t.Fatalf("core holds %d files", len(core.states))
	}
	if st, err := os.Stat(o.DoneFile); err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("the done file: %v %v", st, err)
	}
	// Same size, mtime and inode, other bytes: a file read again would be sent again.
	rewrite(t, tr.Abs, "{\"b\":2}\n")
	rewrite(t, nf.Abs, "two")
	begins := core.begins
	u = New(core, "m", o) // a new process
	u.sleep = noSleep
	runOnce(u, []discover.File{tr, nf})
	if core.begins != begins {
		t.Fatalf("a file the last run saved as done was read again: %v", core.begun[begins:])
	}
	// Core's state of notes.txt moved since: it is read, and its new bytes go up.
	core.states["notes.txt"].Generation++
	u = New(core, "m", o)
	u.sleep = noSleep
	runOnce(u, []discover.File{tr, nf})
	if got := core.begun[begins:]; !slices.Equal(got, []string{"notes.txt"}) {
		t.Fatalf("begins %v, want notes.txt only", got)
	}
}

// A live commit uses up the backfill's commit budget too: the backfill's next commit waits
// time.Minute / CommitsPerMinute after it (#9236).
func TestALiveCommitHoldsTheNextBackfillCommit(t *testing.T) {
	core := newCore()
	u := New(core, "m", Options{ChunkMax: 16, Idle: time.Minute, BackfillTurn: time.Hour, CommitsPerMinute: 12})
	clocked(u, core)
	dir := t.TempDir()
	live := file(t, dir, "live.txt", "l", true, 0)
	ended := file(t, dir, "ended.txt", "e", false, time.Hour)
	if err := u.Pass(context.Background(), []discover.File{ended, live}); err != nil {
		t.Fatal(err)
	}
	if len(core.commits) != 2 {
		t.Fatalf("%d commits", len(core.commits))
	}
	if gap := core.commits[1].Sub(core.commits[0]); gap < time.Minute/12 {
		t.Fatalf("the backfill committed %v after a live commit, want %v", gap, time.Minute/12)
	}
}

// After a slow answer, an ended file that needs no write is passed over at once; only a file
// that is written waits for core (#9236).
func TestTheBackfillWaitsOnlyBeforeAWrite(t *testing.T) {
	core := newCore()
	u := newUploader(core)
	_, slept := clocked(u, core)
	core.slow = 2 * time.Second
	u.o.BackfillTurn = time.Hour
	dir := t.TempDir()
	a := file(t, dir, "a.txt", "a", false, time.Hour)
	b := file(t, dir, "b.txt", "b", false, time.Hour)
	if err := u.Pass(context.Background(), []discover.File{a, b}); err != nil {
		t.Fatal(err)
	}
	*slept = nil
	if err := u.Pass(context.Background(), []discover.File{a, b}); err != nil {
		t.Fatal(err)
	}
	if len(*slept) != 0 {
		t.Fatalf("the backfill waited %v before files that need no write", *slept)
	}
	c := file(t, dir, "c.txt", "c", false, time.Hour)
	if err := u.Pass(context.Background(), []discover.File{a, b, c}); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(*slept, []time.Duration{slowFactor * core.slow}) {
		t.Fatalf("slept %v, want one wait of %v before c", *slept, slowFactor*core.slow)
	}
}

// An ended transcript waits for core only before a chunk it sends: an unended last line
// costs no wait (#9240).
func TestAnEndedTranscriptWaitsOnlyBeforeAChunk(t *testing.T) {
	core := newCore()
	u := newUploader(core)
	_, slept := clocked(u, core)
	core.slow = 2 * time.Second
	u.o.BackfillTurn = time.Hour
	u.o.Idle = 24 * 365 * time.Hour // the unended last line is not sent as an idle tail
	dir := t.TempDir()
	f := file(t, dir, "transcript.jsonl", "{\"a\":1}\n", false, time.Hour)
	if err := u.Pass(context.Background(), []discover.File{f}); err != nil {
		t.Fatal(err)
	}
	*slept = nil
	f = file(t, dir, "transcript.jsonl", "{\"a\":1}\n{\"b\"", false, time.Hour)
	if err := u.Pass(context.Background(), []discover.File{f}); err != nil {
		t.Fatal(err)
	}
	if len(*slept) != 0 {
		t.Fatalf("the backfill waited %v before an unended line it does not send", *slept)
	}
	if got := core.transcript("transcript.jsonl", 0); string(got) != "{\"a\":1}\n" {
		t.Fatalf("core holds %q", got)
	}
	f = file(t, dir, "transcript.jsonl", "{\"a\":1}\n{\"b\":2}\n", false, time.Hour)
	if err := u.Pass(context.Background(), []discover.File{f}); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(*slept, []time.Duration{slowFactor * core.slow}) {
		t.Fatalf("slept %v, want one wait of %v before the new chunk", *slept, slowFactor*core.slow)
	}
	if got := core.transcript("transcript.jsonl", 0); string(got) != "{\"a\":1}\n{\"b\":2}\n" {
		t.Fatalf("core holds %q", got)
	}
}

// When core is slow past the pass's backfill turn, the pass opens no ended file: one whose
// bytes are in core, and which it marks done once it reads it, stays unread. The live files
// still go up (#9240).
func TestAnOverTurnOpensNoEndedFile(t *testing.T) {
	core := newCore()
	u := newUploader(core)
	_, slept := clocked(u, core)
	u.o.BackfillTurn = time.Minute
	dir := t.TempDir()
	a := file(t, dir, "a.txt", "a", false, time.Hour)
	if err := u.Pass(context.Background(), []discover.File{a}); err != nil {
		t.Fatal(err)
	}
	k := key(session, "a.txt")
	if _, ok := u.done[k]; !ok {
		t.Fatal("a is not done after its upload")
	}
	delete(u.done, k)
	u.calm = u.now().Add(2 * time.Minute)
	*slept = nil
	live := file(t, dir, "live.txt", "l", true, 0)
	if err := u.Pass(context.Background(), []discover.File{a, live}); err != nil {
		t.Fatal(err)
	}
	if _, ok := u.done[k]; ok {
		t.Fatal("an ended file was opened and read after the turn was over")
	}
	if len(*slept) != 0 {
		t.Fatalf("the pass waited %v", *slept)
	}
	if _, ok := core.states["live.txt"]; !ok {
		t.Fatal("the live file was not sent")
	}
}

// The other half of turnOver: the pass's own turn has run out while core is calm.
func TestAPassPastItsTurnOpensNoEndedFile(t *testing.T) {
	core := newCore()
	u := newUploader(core)
	at, slept := clocked(u, core)
	u.o.BackfillTurn = time.Minute
	// Each read of the clock moves it past the turn the pass set when it reached the ended files.
	u.now = func() time.Time {
		now := *at
		*at = at.Add(2 * time.Minute)
		return now
	}
	dir := t.TempDir()
	a := file(t, dir, "a.txt", "a", false, time.Hour)
	live := file(t, dir, "live.txt", "l", true, 0)
	if !u.calm.IsZero() {
		t.Fatalf("core is not calm: %v", u.calm)
	}
	if err := u.Pass(context.Background(), []discover.File{a, live}); err != nil {
		t.Fatal(err)
	}
	if _, ok := core.states["a.txt"]; ok {
		t.Fatal("an ended file was sent after the turn ran out")
	}
	if len(*slept) != 0 {
		t.Fatalf("the pass waited %v", *slept)
	}
	if _, ok := core.states["live.txt"]; !ok {
		t.Fatal("the live file was not sent")
	}
}

// The backfill's turn starts when the pass reaches the ended sessions, so live uploads that take
// longer than the turn do not use it up: on a machine that is always busy, the ended sessions
// would otherwise never be sent.
func TestSlowLiveUploadsLeaveTheBackfillItsTurn(t *testing.T) {
	core := newCore()
	u := newUploader(core)
	clocked(u, core)
	core.slow = time.Second
	u.o.BackfillTurn = time.Minute
	dir := t.TempDir()
	var list []discover.File
	for i := range 40 { // a begin and a commit each: 80 s
		n := fmt.Sprintf("live-%02d.txt", i)
		list = append(list, file(t, dir, n, n, true, 0))
	}
	list = append(list, file(t, dir, "ended.txt", "e", false, time.Hour))
	if err := u.Pass(context.Background(), list); err != nil {
		t.Fatal(err)
	}
	if core.states["ended.txt"] == nil {
		t.Fatal("the ended session's file was not sent after 80 s of live uploads")
	}
}

// The backfill's turn ends BackfillTurn after the pass reached the ended sessions: not sooner for the
// live uploads before it, and not later for the ended files that are left.
func TestTheBackfillsTurnEndsAfterItsFirstFile(t *testing.T) {
	core := newCore()
	u := newUploader(core)
	clocked(u, core)
	core.slow = 100 * time.Millisecond // under slowAnswer, so no wait holds the backfill back
	u.o.BackfillTurn = 10 * time.Second
	dir := t.TempDir()
	var list []discover.File
	for i := range 100 { // a begin and a commit each: 20 s
		n := fmt.Sprintf("live-%03d.txt", i)
		list = append(list, file(t, dir, n, n, true, 0))
	}
	for i := range 100 { // 20 s too
		n := fmt.Sprintf("ended-%03d.txt", i)
		list = append(list, file(t, dir, n, n, false, time.Hour))
	}
	var ended []time.Time
	u.sent = func(f discover.File) {
		if !f.Live {
			ended = append(ended, u.now())
		}
	}
	if err := u.Pass(context.Background(), list); err != nil {
		t.Fatal(err)
	}
	if want := 50; len(ended) != want {
		t.Fatalf("%d ended files were sent, want the %d of one turn", len(ended), want)
	}
	if d := ended[len(ended)-1].Sub(ended[0]); d >= u.o.BackfillTurn {
		t.Fatalf("an ended file was sent %v after the first", d)
	}
}

// lately is f as its session wrote it d before at.
func lately(f discover.File, at time.Time, d time.Duration) discover.File {
	f.ModTime = at.Add(-d)
	return f
}

// What an ended session wrote lately goes before the backfill and without its limits, as it would
// have while the session ran: a session of a few seconds has ended before a pass sees it live.
func TestAShortSessionsFilesDoNotWaitForTheBackfill(t *testing.T) {
	core := newCore()
	u := newUploader(core)
	at, slept := clocked(u, core)
	u.o.Rate, u.o.CommitsPerMinute, u.o.BackfillTurn = 1, 1, time.Hour
	dir := t.TempDir()
	old := file(t, dir, "uploads/a-old.txt", "old", false, time.Hour)
	past := lately(file(t, dir, "uploads/b-past.txt", "past", false, 0), *at, recentFor)
	short := lately(file(t, dir, "transcript.jsonl", "{}\n", false, 0), *at, time.Second)
	side := lately(file(t, dir, "uploads/c-side.txt", "side", false, 0), *at, time.Second)
	live := file(t, dir, "uploads/d-live.txt", "live", true, time.Hour)
	u.sent = func(f discover.File) {
		if f.Path == old.Path && len(*slept) != 0 {
			t.Errorf("the short session's files waited %v", *slept)
		}
	}
	if err := u.Pass(context.Background(), []discover.File{old, past, short, side, live}); err != nil {
		t.Fatal(err)
	}
	if want := []string{live.Path, short.Path, side.Path, old.Path, past.Path}; !slices.Equal(core.begun, want) {
		t.Fatalf("begins %v, want %v", core.begun, want)
	}
}

// scanned gives u one scan, once its clock is at when.
func scanned(u *Uploader, when time.Time, files ...discover.File) {
	u.next = func() (discover.Result, bool) {
		if u.now().Before(when) {
			return discover.Result{}, false
		}
		u.next = func() (discover.Result, bool) { return discover.Result{}, false }
		return discover.Result{Files: files}, true
	}
}

// A scan that comes while the backfill waits has its live files, and those a session that ended
// meanwhile wrote, sent at once. The backfill then goes on, with the turn it had left.
func TestANewerScansFilesGoDuringTheBackfill(t *testing.T) {
	core := newCore()
	u := newUploader(core)
	at, _ := clocked(u, core)
	start := *at
	u.o.CommitsPerMinute, u.o.BackfillTurn = 1, 2*time.Minute
	dir := t.TempDir()
	var old []discover.File
	for _, n := range []string{"a", "b", "c"} {
		old = append(old, file(t, dir, "uploads/"+n+".txt", n, false, time.Hour))
	}
	live := file(t, dir, "uploads/live.txt", "live", true, time.Hour)
	short := lately(file(t, dir, "transcript.jsonl", "{}\n", false, 0), start.Add(10*time.Second), 0)
	scanned(u, start.Add(10*time.Second), append([]discover.File{short, live}, old...)...)
	when := map[string]time.Duration{}
	u.sent = func(f discover.File) {
		if when[f.Path] = u.now().Sub(start); f.Path == live.Path {
			*at = at.Add(time.Minute) // its upload is slow
		}
	}
	if err := u.Pass(context.Background(), old); err != nil {
		t.Fatal(err)
	}
	if d := when[live.Path]; d < 10*time.Second || d > 10*time.Second+newsEvery {
		t.Fatalf("the live file went after %v, of a scan that came after 10s", d)
	}
	if d := when[short.Path] - time.Minute; d < 10*time.Second || d > 10*time.Second+newsEvery {
		t.Fatalf("the ended session's file went %v after, of a scan that came after 10s", d)
	}
	// a at 0 s, b at 60 s, and c past the 2 minutes only by the minute the live file took.
	if len(core.commits) != 5 {
		t.Fatalf("begins %v, commits %v", core.begun, core.commits)
	}
}

// A failure of a live file of a newer scan ends the pass, which answers it, so Run waits before
// the next one instead of trying again at each scan.
func TestANewerScansLiveFailureEndsThePass(t *testing.T) {
	logs(t)
	core := newCore()
	u := newUploader(core)
	clocked(u, core)
	dir := t.TempDir()
	old := file(t, dir, "uploads/a.txt", "a", false, time.Hour)
	core.beginFails = attempts
	scanned(u, u.now(), file(t, dir, "uploads/live.txt", "live", true, 0), old)
	err := u.Pass(context.Background(), []discover.File{old})
	if err == nil {
		t.Fatal("the live file's failure is not the pass's")
	}
	if slices.Contains(core.begun, old.Path) {
		t.Fatalf("the backfill went on: begins %v", core.begun)
	}
}

// A live session that writes at every scan does not hold a backfill commit back: that waits for
// the cap once, and the backfill's own commits stay as far apart as the cap has them.
func TestASessionThatKeepsWritingDoesNotHoldTheBackfillBack(t *testing.T) {
	core := newCore()
	u := newUploader(core)
	at, _ := clocked(u, core)
	start := *at
	u.o.CommitsPerMinute, u.o.BackfillTurn = 12, time.Minute
	dir := t.TempDir()
	var old []discover.File
	for _, n := range []string{"a", "b", "c"} {
		old = append(old, file(t, dir, "uploads/"+n+".txt", n, false, time.Hour))
	}
	scans := 0
	u.next = func() (discover.Result, bool) {
		if scans++; scans > 1000 {
			t.Fatal("the pass does not end")
		}
		live := file(t, dir, "uploads/live.txt", fmt.Sprint("live ", scans), true, 0)
		return discover.Result{Files: append([]discover.File{live}, old...)}, true
	}
	var backfilled []time.Duration
	u.sent = func(f discover.File) {
		if !f.Live {
			backfilled = append(backfilled, u.now().Sub(start))
		}
	}
	if err := u.Pass(context.Background(), old); err != nil {
		t.Fatal(err)
	}
	if len(backfilled) != 3 || backfilled[2] > 20*time.Second {
		t.Fatalf("the backfill's files went at %v", backfilled)
	}
	for _, f := range old {
		if core.states[f.Path] == nil {
			t.Fatalf("%s is not in core after %v", f.Path, at.Sub(start))
		}
	}
}

// A newer scan can list the file that the backfill is sending as a live session's: it is not
// sent beside itself, but at the next pass.
func TestANewerScanLeavesTheFileUnderWay(t *testing.T) {
	core := newCore()
	u := newUploader(core)
	at, _ := clocked(u, core)
	u.o.Rate, u.o.BackfillTurn = 1, time.Hour
	old := file(t, t.TempDir(), "transcript.jsonl", "{\"a\":1}\n", false, time.Hour)
	live := old
	live.Live = true
	scanned(u, at.Add(time.Second), live)
	if err := u.Pass(context.Background(), []discover.File{old}); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(core.begun, []string{old.Path}) || len(u.stale) != 0 {
		t.Fatalf("begins %v, stale %v", core.begun, u.stale)
	}
}

// What ends the pass during a wait of the backfill ends the wait too: the write that waited goes,
// and the next pass begins.
func TestAStoppedPassDoesNotSleepOn(t *testing.T) {
	logs(t)
	core := newCore()
	u := newUploader(core)
	at, _ := clocked(u, core)
	start := *at
	u.o.Rate = 1
	dir := t.TempDir()
	old := file(t, dir, "uploads/old.txt", strings.Repeat("x", 600), false, time.Hour)
	next := file(t, dir, "uploads/older.txt", "older", false, time.Hour)
	live := file(t, dir, "uploads/live.txt", "live", true, 0)
	scanned(u, start.Add(10*time.Second), live, old, next)
	u.sent = func(f discover.File) {
		if f.Path == next.Path {
			t.Error("the backfill went on")
		}
	}
	u.next = func(give func() (discover.Result, bool)) func() (discover.Result, bool) {
		return func() (discover.Result, bool) {
			scan, ok := give()
			if ok {
				core.beginFails = attempts
			}
			return scan, ok
		}
	}(u.next)
	if err := u.Pass(context.Background(), []discover.File{old, next}); err == nil {
		t.Fatal("the live file's failure is not the pass's")
	}
	if d := at.Sub(start); d > 2*time.Minute {
		t.Fatalf("the pass slept on for %v", d)
	}
}

// A live session with very many files (a clone in its scratchpad) takes its turn of a pass, not all of it:
// the ended sessions get theirs in the same pass, a newer scan's live files add nothing to it, and
// the next pass goes on with the files that are left.
func TestALiveSessionsManyFilesLeaveTheBackfillItsTurn(t *testing.T) {
	core := newCore()
	u := newUploader(core)
	at, _ := clocked(u, core)
	core.slow = time.Second
	u.o.LiveFilesTurn, u.o.BackfillTurn = 20*time.Second, time.Hour
	dir := t.TempDir()
	var many []discover.File
	for i := range 30 { // a begin and a commit each: 60 s
		n := fmt.Sprintf("scratchpad/f%02d.txt", i)
		many = append(many, file(t, dir, n, n, true, 0))
	}
	old := of(file(t, dir, "transcript.jsonl", "{}\n", false, time.Hour), sessionB)
	files := append(slices.Clone(many), old)
	scanned(u, at.Add(30*time.Second), files...)
	if err := u.Pass(context.Background(), files); err != nil {
		t.Fatal(err)
	}
	if core.states[old.Path] == nil {
		t.Fatalf("the ended session waits for every live file: begins %v", core.begun)
	}
	if n := len(core.begun); n != 11 {
		t.Fatalf("%d begins, want 10 of the live session in its turn and the ended one's: %v", n, core.begun)
	}
	for range 2 {
		if err := u.Pass(context.Background(), files); err != nil {
			t.Fatal(err)
		}
	}
	if len(core.begun) != 31 || len(core.states) != 31 {
		t.Fatalf("%d begins and %d files in core after three passes, want each of the 31 once", len(core.begun), len(core.states))
	}
}

// A live transcript goes before every live session's other files, and has no turn that ends.
func TestALiveTranscriptGoesBeforeTheLiveFiles(t *testing.T) {
	core := newCore()
	u := newUploader(core)
	clocked(u, core)
	core.slow = time.Second
	u.o.LiveFilesTurn = time.Second
	dir := t.TempDir()
	files := []discover.File{file(t, dir, "scratchpad/a.txt", "a", true, 0), file(t, dir, "scratchpad/b.txt", "b", true, 0),
		of(file(t, dir, "subagents/agent-x.jsonl", "{}\n", true, 0), sessionB), of(file(t, dir, "transcript.jsonl", "{}\n", true, 0), sessionB)}
	if err := u.Pass(context.Background(), files); err != nil {
		t.Fatal(err)
	}
	if want := []string{"transcript.jsonl", "subagents/agent-x.jsonl", "scratchpad/a.txt"}; !slices.Equal(core.begun, want) {
		t.Fatalf("begins %v, want %v", core.begun, want)
	}
}

// The sessions of the backfill take turns too, transcripts first, so one that ended with very many
// files does not hold back the ones listed after it.
func TestTheBackfillsSessionsTakeTurns(t *testing.T) {
	core := newCore()
	u := newUploader(core)
	clocked(u, core)
	u.o.BackfillTurn = time.Hour
	dir := t.TempDir()
	files := []discover.File{file(t, dir, "scratchpad/a.txt", "a", false, time.Hour), file(t, dir, "scratchpad/b.txt", "b", false, time.Hour),
		of(file(t, dir, "scratchpad/c.txt", "c", false, time.Hour), sessionB), of(file(t, dir, "transcript.jsonl", "{}\n", false, time.Hour), sessionB)}
	if err := u.Pass(context.Background(), files); err != nil {
		t.Fatal(err)
	}
	if want := []string{"transcript.jsonl", "scratchpad/a.txt", "scratchpad/c.txt", "scratchpad/b.txt"}; !slices.Equal(core.begun, want) {
		t.Fatalf("begins %v, want %v", core.begun, want)
	}
}

// A live file that is in core as the scan saw it is not opened, and uses none of the live files' turn.
func TestALiveFileInCoreUsesNoTurn(t *testing.T) {
	core := newCore()
	u := newUploader(core)
	at, _ := clocked(u, core)
	core.slow = time.Second
	u.o.LiveFilesTurn = time.Second
	dir := t.TempDir()
	a, b := file(t, dir, "scratchpad/a.txt", "a", true, 0), file(t, dir, "scratchpad/b.txt", "b", true, 0)
	if err := u.Pass(context.Background(), []discover.File{a}); err != nil {
		t.Fatal(err)
	}
	u.liveSpent = 0
	was := u.now
	u.now = func() time.Time { *at = at.Add(time.Millisecond); return *at } // what is timed takes time
	if err := u.one(context.Background(), a); err != nil || u.liveSpent != 0 {
		t.Fatalf("the file in core took %v of the turn, err %v", u.liveSpent, err)
	}
	u.now = was
	if err := u.Pass(context.Background(), []discover.File{a, b}); err != nil {
		t.Fatal(err)
	}
	if want := []string{a.Path, b.Path}; !slices.Equal(core.begun, want) {
		t.Fatalf("begins %v, want %v", core.begun, want)
	}
}

// After a restart the files that core holds of the live sessions, and those of the asked ones, are known
// as sent in the first pass: none waits for another session's upload.
func TestTheFilesInCoreGoBeforeTheUploads(t *testing.T) {
	for name, live := range map[string]bool{"live": true, "asked": false} {
		t.Run(name, func(t *testing.T) {
			core, _, _, _ := newPushCore(t)
			dir := t.TempDir()
			var held []discover.File
			for i := range 20 {
				n := fmt.Sprintf("scratchpad/held%02d.txt", i)
				held = append(held, of(file(t, dir, n, n, live, time.Hour), sessionB))
			}
			if err := newUploader(core.fakeCore).Pass(context.Background(), held); err != nil {
				t.Fatal(err)
			}
			core.begun = nil
			u := newUploader(core.fakeCore)
			u.api = core
			clocked(u, core.fakeCore)
			core.slow = time.Second
			u.o.LiveFilesTurn = 4 * time.Second // two uploads
			if !live {
				core.pushes = []registry.Push{{ID: 1, SessionID: session}, {ID: 2, SessionID: sessionB}}
			}
			var files []discover.File
			for i := range 5 {
				n := fmt.Sprintf("scratchpad/new%d.txt", i)
				files = append(files, file(t, dir, n, n, live, time.Hour))
			}
			files = append(files, held...)
			if err := u.Pass(context.Background(), files); err != nil {
				t.Fatal(err)
			}
			for _, f := range held {
				if !u.inCore(f) {
					t.Fatalf("%s is not known as sent; begins %v", f.Path, core.begun)
				}
			}
			if len(core.begun) != 2 {
				t.Fatalf("begins %v, want two new files in the turn", core.begun)
			}
		})
	}
}
