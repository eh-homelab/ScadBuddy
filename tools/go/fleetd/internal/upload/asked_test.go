package upload

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/registry"
)

type answered struct {
	id            int64
	files, unsent int
}

// pushCore is fakeCore with core's archive pushes (#11410): a push stays listed until fleetd
// answers that every file is sent.
type pushCore struct {
	*fakeCore
	pushes  []registry.Push
	answers []answered
	err     error // the answer to every read and answer, when set
}

func (c *pushCore) ArchivePushes(_ context.Context, _ string, after int64, _ int) ([]registry.Push, bool, error) {
	if c.err != nil {
		return nil, false, c.err
	}
	var out []registry.Push
	for _, p := range c.pushes {
		if p.ID > after {
			out = append(out, p)
		}
	}
	return out, false, nil
}

func (c *pushCore) AnswerPush(_ context.Context, _ string, id int64, files, unsent int) error {
	if c.err != nil {
		return c.err
	}
	i := slices.IndexFunc(c.pushes, func(p registry.Push) bool { return p.ID == id })
	if i < 0 {
		return &registry.ProblemError{Status: 404, Reason: "unknown-push"}
	}
	c.answers = append(c.answers, answered{id, files, unsent})
	if unsent == 0 {
		c.pushes = slices.Delete(c.pushes, i, i+1)
	}
	return nil
}

func (c *pushCore) last() answered {
	if len(c.answers) == 0 {
		return answered{}
	}
	return c.answers[len(c.answers)-1]
}

func newPushCore(t *testing.T) (*pushCore, *Uploader, *time.Time, *[]time.Duration) {
	t.Helper()
	core := &pushCore{fakeCore: newCore()}
	u := newUploader(core.fakeCore)
	u.api = core
	at, slept := clocked(u, core.fakeCore)
	return core, u, at, slept
}

// of is f as a file of the session id.
func of(f discover.File, id string) discover.File { f.SessionID = id; return f }

func pass(t *testing.T, u *Uploader, files ...discover.File) {
	t.Helper()
	if err := u.Pass(context.Background(), files); err != nil {
		t.Fatal(err)
	}
}

// An archived session's files go after the live ones and before every other ended session's,
// with no rate or commit limit, and core is told once a scan from after the archive lists them.
func TestAnArchivedSessionsFilesGoNext(t *testing.T) {
	core, u, at, slept := newPushCore(t)
	rescans := 0
	u.o.Rate, u.o.CommitsPerMinute = 1, 1
	u.o.Rescan = func() { rescans++ }
	core.pushes = []registry.Push{{ID: 7, SessionID: sessionB}}
	dir := t.TempDir()
	other := file(t, dir, "uploads/other.txt", "other", false, time.Hour)
	mine := of(file(t, dir, "uploads/mine.txt", "mine", false, time.Hour), sessionB)
	tail := of(file(t, dir, "transcript.jsonl", "{}\n{\"cut\"", false, 0), sessionB)
	live := file(t, dir, "uploads/live.txt", "live", true, 0)
	pass(t, u, other, mine, tail, live)
	// The push waits for a newer scan, so the backfill leaves its turn to a next pass.
	pass(t, u, other, mine, tail, live)
	if !slices.Equal(core.begun, []string{"uploads/live.txt", "transcript.jsonl", "uploads/mine.txt"}) {
		t.Fatalf("begins %v", core.begun)
	}
	if got := string(core.transcript("transcript.jsonl", 0)); got != "{}\n{\"cut\"" {
		t.Fatalf("core holds %q of the ended transcript", got)
	}
	if rescans != 1 || len(core.answers) != 0 {
		t.Fatalf("%d rescans, answers %v before a new full scan", rescans, core.answers)
	}
	*at = at.Add(time.Second)
	u.fullAt = *at
	u.sent = func(f discover.File) {
		if f.Path == "uploads/other.txt" && (len(*slept) != 0 || len(core.answers) != 1) {
			t.Errorf("the backfill went on after waits %v and answers %v", *slept, core.answers)
		}
	}
	pass(t, u, other, mine, tail)
	if core.begun[len(core.begun)-1] != "uploads/other.txt" {
		t.Fatalf("begins %v", core.begun)
	}
	if core.last() != (answered{7, 2, 0}) || len(u.asked) != 0 {
		t.Fatalf("answers %v, asked %v", core.answers, u.asked)
	}
	pass(t, u, mine, tail)
	if len(core.answers) != 1 {
		t.Fatalf("core was told again: %v", core.answers)
	}
}

// A file core refuses, or that fleetd never sends, is counted as unsent, again only when the count
// changes; the push stays asked for and ends once the rest is sent.
func TestCoreIsToldWhichFilesAreNotSent(t *testing.T) {
	core, u, at, _ := newPushCore(t)
	core.pushes = []registry.Push{{ID: 1, SessionID: session}}
	core.refuse = map[string]bool{"uploads/bad.txt": true}
	u.fullAt, u.unsendable = at.Add(time.Second), map[string]int{session: 1, sessionB: 4}
	dir := t.TempDir()
	good := file(t, dir, "uploads/good.txt", "good", false, time.Hour)
	bad := file(t, dir, "uploads/bad.txt", "bad", false, time.Hour)
	empty := file(t, dir, "paste-cache/0.txt", "", false, time.Hour)
	pass(t, u, good, bad, empty)
	pass(t, u, good, bad, empty)
	if len(core.answers) != 1 || core.last() != (answered{1, 3, 2}) {
		t.Fatalf("answers %v", core.answers)
	}
	core.refuse, u.unsendable = nil, nil
	*at = at.Add(refusedWait)
	pass(t, u, good, bad)
	if core.last() != (answered{1, 2, 0}) {
		t.Fatalf("answers %v", core.answers)
	}
}

// A session with no file left on the machine is answered as none, a cleared mark drops the push,
// and a swept or not yet reported session is sent when core asks for it.
func TestAPushWithoutFilesAndAPushThatIsOver(t *testing.T) {
	core, u, at, _ := newPushCore(t)
	core.pushes = []registry.Push{{ID: 1, SessionID: sessionB}}
	u.fullAt = at.Add(time.Second)
	pass(t, u)
	if core.last() != (answered{1, 0, 0}) {
		t.Fatalf("answers %v", core.answers)
	}

	*at = at.Add(askedEvery)
	u.fullAt = at.Add(time.Second)
	core.pushes = []registry.Push{{ID: 2, SessionID: session}}
	u.o.Known = func(string) bool { return false }
	u.swept = map[string]bool{session: true}
	core.refuse = map[string]bool{"uploads/a.txt": true}
	a := file(t, t.TempDir(), "uploads/a.txt", "a", false, time.Hour)
	pass(t, u, a)
	if core.begins != 1 || core.last() != (answered{2, 1, 1}) {
		t.Fatalf("%d begins, answers %v", core.begins, core.answers)
	}
	core.pushes, u.unsendable = nil, map[string]int{session: 1}
	pass(t, u, a) // the count changed, and core says the push is over
	if len(u.asked) != 0 {
		t.Fatalf("still asked: %v", u.asked)
	}
}

// A session that ran again and was archived again has a new push: fleetd answers that one, once a
// scan from after it lists the files the new run wrote, and never the push it replaced.
func TestASecondArchiveIsAnsweredForItself(t *testing.T) {
	core, u, at, _ := newPushCore(t)
	core.pushes = []registry.Push{{ID: 1, SessionID: session}}
	core.refuse = map[string]bool{"uploads/a.txt": true}
	dir := t.TempDir()
	a := file(t, dir, "uploads/a.txt", "a", false, time.Hour)
	u.fullAt = at.Add(time.Second)
	pass(t, u, a)
	if core.last() != (answered{1, 1, 1}) {
		t.Fatalf("answers %v", core.answers)
	}
	*at = at.Add(refusedWait)
	u.fullAt = *at
	core.refuse, core.pushes = nil, []registry.Push{{ID: 2, SessionID: session}}
	pass(t, u, a)
	if len(core.answers) != 1 {
		t.Fatalf("answered %v from a scan before the second archive", core.answers)
	}
	*at = at.Add(time.Second)
	u.fullAt = *at
	pass(t, u, a, file(t, dir, "uploads/b.txt", "b", false, time.Hour))
	if len(core.answers) != 2 || core.last() != (answered{2, 2, 0}) {
		t.Fatalf("answers %v", core.answers)
	}
}

// A session core asks for is compared with what core holds now: files fleetd sent earlier and core
// has since deleted are sent whole again, and another session's are left alone.
func TestAnAskedSessionIsSentAgainWhenCoreLostIt(t *testing.T) {
	core, u, at, _ := newPushCore(t)
	dir := t.TempDir()
	mine := []discover.File{file(t, dir, "uploads/a.txt", "a", false, time.Hour), file(t, dir, "transcript.jsonl", "{}\n", false, time.Hour)}
	other := of(file(t, dir, "uploads/b.txt", "b", false, time.Hour), sessionB)
	all := append([]discover.File{other}, mine...)
	pass(t, u, all...)
	if len(core.begun) != 3 {
		t.Fatalf("begins %v", core.begun)
	}
	core.lose("uploads/a.txt", "transcript.jsonl")
	pass(t, u, all...)
	if len(core.begun) != 3 {
		t.Fatalf("sent with nothing asked: %v", core.begun)
	}
	core.begun = nil
	core.pushes = []registry.Push{{ID: 1, SessionID: session}}
	*at = at.Add(askedEvery)
	u.fullAt = at.Add(time.Second)
	pass(t, u, all...)
	slices.Sort(core.begun)
	if !slices.Equal(core.begun, []string{"transcript.jsonl", "uploads/a.txt"}) {
		t.Fatalf("begins %v", core.begun)
	}
	if got := string(core.transcript("transcript.jsonl", 0)); got != "{}\n" {
		t.Fatalf("core holds %q", got)
	}
	if core.last() != (answered{1, 2, 0}) {
		t.Fatalf("answers %v", core.answers)
	}
}

// A new archive cuts the backfill's turn short, so its files wait for no turn to end.
func TestAnArchiveCutsTheBackfillShort(t *testing.T) {
	core, u, _, _ := newPushCore(t)
	u.o.CommitsPerMinute, u.o.BackfillTurn = 1, time.Hour
	dir := t.TempDir()
	var files []discover.File
	for i, n := range []string{"a", "b", "c"} { // a session each, so mine comes after them in the backfill
		id := fmt.Sprintf("aaaaaaaa-1111-4111-8111-11111111111%d", i)
		files = append(files, of(file(t, dir, "uploads/"+n+".txt", n, false, time.Hour), id))
	}
	mine := of(file(t, dir, "uploads/mine.txt", "mine", false, time.Hour), sessionB)
	u.sent = func(f discover.File) {
		if f.Path == "uploads/b.txt" {
			core.pushes = []registry.Push{{ID: 1, SessionID: sessionB}}
		}
	}
	pass(t, u, append(files, mine)...)
	pass(t, u, append(files, mine)...)
	if !slices.Equal(core.begun[:3], []string{"uploads/a.txt", "uploads/b.txt", "uploads/mine.txt"}) {
		t.Fatalf("begins %v", core.begun)
	}
}

// An archive of a session whose files are all in core is never answered with a file that is not
// sent: not when the archive comes during the backfill, which forgets what the uploader kept of the
// session, nor when the scan at hand still lists the transcript as it was before its last lines.
func TestAnArchiveOfASentSessionIsNotAnsweredAsUnsent(t *testing.T) {
	for name, stale := range map[string]bool{"during the backfill": false, "from an older scan": true} {
		t.Run(name, func(t *testing.T) {
			core, u, at, _ := newPushCore(t)
			dir := t.TempDir()
			before := of(file(t, dir, "transcript.jsonl", "{}\n", false, 2*time.Hour), sessionB)
			mine := of(file(t, dir, "transcript.jsonl", "{}\n{}\n", false, time.Hour), sessionB)
			other := []discover.File{file(t, dir, "uploads/a.txt", "a", false, time.Hour), file(t, dir, "uploads/b.txt", "b", false, time.Hour)}
			pass(t, u, mine)
			ask := func() { core.pushes = []registry.Push{{ID: 1, SessionID: sessionB}} }
			if stale {
				mine = before
				*at = at.Add(askedEvery)
				ask()
			} else {
				u.sent = func(f discover.File) {
					if f.Path == "uploads/a.txt" {
						*at = at.Add(askedEvery)
						ask()
					}
				}
			}
			pass(t, u, append(other, mine)...)
			if len(u.asked) != 1 || len(core.answers) != 0 {
				t.Fatalf("asked %v, answers %v before a new full scan", u.asked, core.answers)
			}
			*at = at.Add(time.Second)
			u.fullAt = *at
			pass(t, u, append(other, mine)...)
			if !slices.Equal(core.answers, []answered{{1, 1, 0}}) {
				t.Fatalf("answers %v", core.answers)
			}
		})
	}
}

// A core without the route asks for nothing, and a failed read keeps what was asked.
func TestThePushesAreOptional(t *testing.T) {
	core, u, at, _ := newPushCore(t)
	core.pushes = []registry.Push{{ID: 1, SessionID: session}}
	pass(t, u)
	core.err = errors.New("no answer")
	*at = at.Add(askedEvery)
	pass(t, u)
	if len(u.asked) != 1 {
		t.Fatalf("a failed read dropped the push")
	}
	core.err = registry.ErrRouteMissing
	*at = at.Add(askedEvery)
	pass(t, u)
	if len(u.asked) != 0 {
		t.Fatalf("a core without the route still asks %v", u.asked)
	}
}

// A person's archive is answered soon on a machine whose live sessions keep the uploader busy: the
// live files that are left wait once a scan can answer it, and that pass begins with it.
func TestAnArchiveDoesNotWaitForTheLiveFiles(t *testing.T) {
	core, u, at, _ := newPushCore(t)
	core.slow = 2 * time.Second
	u.o.LiveFilesTurn = time.Hour
	start := *at
	dir := t.TempDir()
	mine := of(file(t, dir, "transcript.jsonl", "{}\n", false, time.Hour), sessionB)
	files := []discover.File{mine}
	for i := range 30 {
		files = append(files, file(t, dir, fmt.Sprintf("uploads/live-%02d.txt", i), fmt.Sprint(i), true, 0))
	}
	var asked, scan time.Time
	u.sent = func(discover.File) {
		if asked.IsZero() && u.now().Sub(start) > 20*time.Second {
			asked = u.now()
			core.pushes = []registry.Push{{ID: 7, SessionID: sessionB}}
		}
	}
	u.o.Rescan = func() { scan = u.now().Add(5 * time.Second) }
	u.next = func() (discover.Result, bool) {
		if scan.IsZero() || u.now().Before(scan) {
			return discover.Result{}, false
		}
		at := scan
		scan = time.Time{}
		return discover.Result{Files: files, FullAt: at}, true
	}
	pass(t, u, files...)
	next, ok := u.take()
	if !ok {
		t.Fatalf("the pass went on for %v past a scan that could answer the archive", u.now().Sub(asked))
	}
	u.fullAt = next.FullAt
	u.sent = func(f discover.File) {
		if f.Live && len(core.answers) == 0 {
			t.Errorf("%s went before the archive's answer", f.Path)
		}
	}
	pass(t, u, next.Files...)
	if core.last() != (answered{7, 1, 0}) {
		t.Fatalf("answers %v", core.answers)
	}
	for _, f := range files {
		if core.states[f.Path] == nil {
			t.Errorf("%s is not in core", f.Path)
		}
	}
}

// The files of a session with many of them go ahead of the live ones for askedTurn only, and then share
// the live files' turn, so the backfill gets its own in the same pass, whether the session runs or ended.
func TestALargeRefreshLeavesTheBackfillItsTurn(t *testing.T) {
	for _, live := range []bool{true, false} {
		core, u, at, _ := newPushCore(t)
		core.slow = 2 * time.Second
		core.pushes = []registry.Push{{ID: 7, SessionID: sessionB}}
		dir := t.TempDir()
		old := file(t, dir, "uploads/old.txt", "old", false, time.Hour)
		files := []discover.File{old}
		for i := range 60 { // a begin and a commit each: 4 minutes
			files = append(files, of(file(t, dir, fmt.Sprintf("uploads/mine-%02d.txt", i), fmt.Sprint(i), live, time.Hour), sessionB))
		}
		start := *at
		u.fullAt = at.Add(time.Second)
		u.sent = func(f discover.File) {
			if d, most := u.now().Sub(start), askedTurn+u.o.LiveFilesTurn+20*time.Second; f.Path == old.Path && d > most {
				t.Errorf("live %v: the backfill's file went after %v, want %v at most", live, d, most)
			}
		}
		pass(t, u, files...)
		if got := core.last(); core.states[old.Path] == nil || got.files != 60 || got.unsent == 0 || got.unsent > 45 {
			t.Fatalf("live %v: answers %v after one pass", live, core.answers)
		}
		for range 3 {
			pass(t, u, files...)
		}
		if core.last() != (answered{7, 60, 0}) {
			t.Fatalf("live %v: answers %v", live, core.answers)
		}
	}
}

// An asked session's transcripts have no turn that ends, as a live one's have none: an ended session's
// large ones go whole in one pass, and the backfill gets its turn after them in the same pass.
func TestAnAskedSessionsLargeTranscriptsGoWhole(t *testing.T) {
	core, u, at, _ := newPushCore(t)
	core.slow = 2 * time.Second
	core.pushes = []registry.Push{{ID: 7, SessionID: sessionB}}
	dir := t.TempDir()
	old := file(t, dir, "uploads/old.txt", "old", false, time.Hour)
	files := []discover.File{old}
	bodies := map[string]string{}
	for i, n := range []string{"transcript.jsonl", "subagents/agent-a.jsonl", "subagents/agent-b.jsonl"} {
		for line := range 40 { // a chunk each, of a begin and a commit: 160 s
			bodies[n] += fmt.Sprintf("{\"n\":%d}\n", 10000*(i+1)+line)
		}
		files = append(files, of(file(t, dir, n, bodies[n], false, time.Hour), sessionB))
	}
	start := *at
	u.fullAt = at.Add(time.Second)
	u.sent = func(f discover.File) {
		if f.Path != old.Path {
			return
		}
		for n, body := range bodies {
			if got := string(core.transcript(n, 0)); got != body {
				t.Errorf("core holds %d bytes of %s when the backfill begins, want all %d", len(got), n, len(body))
			}
		}
		// Longer than the two turns that other files of an asked session have.
		if d := u.now().Sub(start); d <= askedTurn+u.o.LiveFilesTurn {
			t.Errorf("the transcripts took %v, too little to say that no turn cuts them", d)
		}
	}
	pass(t, u, files...)
	if core.states[old.Path] == nil || core.last() != (answered{7, 3, 0}) {
		t.Fatalf("answers %v after one pass", core.answers)
	}
}

// The live files wait for askedTurn, and no longer.
func TestALargeArchiveLeavesTheLiveFilesTheirTurn(t *testing.T) {
	core, u, at, _ := newPushCore(t)
	core.slow = 2 * time.Second
	core.pushes = []registry.Push{{ID: 7, SessionID: sessionB}}
	dir := t.TempDir()
	live := file(t, dir, "uploads/live.txt", "live", true, 0)
	files := []discover.File{live}
	for i := range 30 {
		files = append(files, of(file(t, dir, fmt.Sprintf("uploads/mine-%02d.txt", i), fmt.Sprint(i), false, time.Hour), sessionB))
	}
	start := *at
	u.fullAt = at.Add(time.Second)
	u.sent = func(f discover.File) {
		if d := u.now().Sub(start); f.Path == live.Path && (d < askedTurn || d > askedTurn+10*time.Second) {
			t.Errorf("the live file went after %v", d)
		}
	}
	pass(t, u, files...)
	pass(t, u, files...)
	if core.last() != (answered{7, 30, 0}) || core.states[live.Path] == nil {
		t.Fatalf("answers %v", core.answers)
	}
}

// An archive ends the pass from within the live files that a newer scan lists during the backfill,
// too: on a busy machine these follow one another for minutes.
func TestAnArchiveDoesNotWaitForANewerScansLiveFiles(t *testing.T) {
	core, u, at, _ := newPushCore(t)
	core.slow = 2 * time.Second
	dir := t.TempDir()
	old := file(t, dir, "uploads/old.txt", "old", false, time.Hour)
	var live []discover.File
	for i := range 30 {
		live = append(live, file(t, dir, fmt.Sprintf("uploads/live-%02d.txt", i), fmt.Sprint(i), true, 0))
	}
	scanned(u, *at, append(live, old)...)
	var asked time.Time
	u.sent = func(f discover.File) {
		if f.Path == live[2].Path {
			asked = u.now()
			core.pushes = []registry.Push{{ID: 7, SessionID: sessionB}}
		}
	}
	pass(t, u, old)
	if d := u.now().Sub(asked); asked.IsZero() || d > 20*time.Second {
		t.Fatalf("the pass went on for %v after the archive", d)
	}
}

// A file core refuses for good is tried ahead of the live files once, not at every pass that its
// push stays asked for.
func TestARefusedFileWaitsForTheLiveFiles(t *testing.T) {
	logs(t)
	core, u, at, _ := newPushCore(t)
	core.pushes = []registry.Push{{ID: 7, SessionID: sessionB}}
	core.refuse = map[string]bool{"uploads/bad.txt": true}
	u.fullAt = at.Add(time.Second)
	dir := t.TempDir()
	bad := of(file(t, dir, "uploads/bad.txt", "bad", false, time.Hour), sessionB)
	pass(t, u, file(t, dir, "uploads/live-a.txt", "a", true, 0), bad)
	if want := []string{bad.Path, "uploads/live-a.txt"}; !slices.Equal(core.begun, want) || core.last() != (answered{7, 1, 1}) {
		t.Fatalf("begins %v, answers %v", core.begun, core.answers)
	}
	core.begun = nil
	*at = at.Add(refusedWait)
	pass(t, u, file(t, dir, "uploads/live-b.txt", "b", true, 0), bad)
	if want := []string{"uploads/live-b.txt", bad.Path}; !slices.Equal(core.begun, want) {
		t.Fatalf("begins %v, want %v", core.begun, want)
	}
}

// An archive reads core's states of that session only: a machine's states can be tens of thousands,
// which take minutes. When that read fails, core hears nothing of the session until one succeeds.
func TestAnArchiveReadsOnlyItsSessionsStates(t *testing.T) {
	logs(t)
	core, u, at, _ := newPushCore(t)
	dir := t.TempDir()
	mine := of(file(t, dir, "transcript.jsonl", "{}\n", false, time.Hour), sessionB)
	other := file(t, dir, "uploads/other.txt", "other", false, time.Hour)
	pass(t, u, mine, other)
	core.pushes = []registry.Push{{ID: 7, SessionID: sessionB}}
	core.reads, core.begun = nil, nil
	core.readErr = &registry.ProblemError{Status: 409}
	*at = at.Add(askedEvery)
	if err := u.Pass(context.Background(), []discover.File{mine, other}); err == nil {
		t.Fatal("a failed read of the states is not the pass's error")
	}
	*at = at.Add(time.Second)
	u.fullAt = *at
	if u.answerAsked(context.Background(), []discover.File{mine, other}); len(core.answers) != 0 {
		t.Fatalf("answers %v before the states were read", core.answers)
	}
	core.readErr = nil
	pass(t, u, mine, other)
	if slices.ContainsFunc(core.reads, func(id string) bool { return id != sessionB }) || len(core.reads) == 0 {
		t.Fatalf("the states of %q were read", core.reads)
	}
	if core.last() != (answered{7, 1, 0}) || len(core.begun) != 0 {
		t.Fatalf("answers %v, begins %v", core.answers, core.begun)
	}
}

// An archive with more files than go ahead of the live ones in one pass keeps its place in the next
// one, though core was told meanwhile that some are not sent.
func TestALargeArchiveKeepsItsPlace(t *testing.T) {
	logs(t)
	core, u, at, _ := newPushCore(t)
	core.pushes = []registry.Push{{ID: 7, SessionID: sessionB}}
	dir := t.TempDir()
	a := of(file(t, dir, "uploads/a.txt", "a", false, time.Hour), sessionB)
	b := of(file(t, dir, "uploads/b.txt", "b", false, time.Hour), sessionB)
	u.fullAt = at.Add(time.Second)
	u.sent = func(f discover.File) {
		core.beginFails = 0
		if f.Path == b.Path {
			core.beginFails = attempts
		}
	}
	pass(t, u, a, b)
	if core.last() != (answered{7, 2, 1}) {
		t.Fatalf("answers %v", core.answers)
	}
	u.sent = func(discover.File) {}
	core.beginFails, core.begun = 0, nil
	live := file(t, dir, "uploads/live.txt", "live", true, 0)
	pass(t, u, live, a, b)
	if want := []string{b.Path, live.Path}; !slices.Equal(core.begun, want) || core.last() != (answered{7, 2, 0}) {
		t.Fatalf("begins %v, want %v; answers %v", core.begun, want, core.answers)
	}
}

// A paste of the archived session that core held under another session, and lost, is sent again, under
// the first session that used it (discover.File's Sessions): core holds it under none then.
func TestAnArchiveComparesASharedPasteToo(t *testing.T) {
	core, u, at, _ := newPushCore(t)
	dir := t.TempDir()
	paste := file(t, dir, "paste-cache/aa.txt", "paste", false, time.Hour)
	paste.Sessions = []string{session, sessionB}
	pass(t, u, paste)
	core.lose(paste.Path)
	core.begun, core.under, core.reads = nil, nil, nil
	core.pushes = []registry.Push{{ID: 7, SessionID: sessionB}}
	*at = at.Add(askedEvery)
	pass(t, u, paste)
	if core.states[paste.Path] == nil || slices.Contains(core.reads, "") {
		t.Fatalf("begins %v, reads %q", core.begun, core.reads)
	}
	if !slices.Equal(core.begun, []string{paste.Path}) || !slices.Equal(core.under, []string{session}) {
		t.Fatalf("begins %v under %v, want the paste once under %s", core.begun, core.under, session)
	}
}

// A core that does not know the filter lists every session's states: one list serves all the
// sessions to read again.
func TestAnOlderCoresListServesEverySession(t *testing.T) {
	core, u, at, _ := newPushCore(t)
	core.unfiltered = true
	dir := t.TempDir()
	a := file(t, dir, "uploads/a.txt", "a", false, time.Hour)
	b := of(file(t, dir, "uploads/b.txt", "b", false, time.Hour), sessionB)
	pass(t, u, a, b)
	core.reads, core.begun = nil, nil
	core.pushes = []registry.Push{{ID: 7, SessionID: session}, {ID: 8, SessionID: sessionB}}
	*at = at.Add(askedEvery)
	pass(t, u, a, b)
	if len(core.reads) != 1 || len(u.stale) != 0 || len(u.states) != 2 {
		t.Fatalf("reads %q, stale %v, %d states", core.reads, u.stale, len(u.states))
	}
}

// An asked session with only files that core refuses left goes on as one not asked for (#11437): behind
// the backfill's limits, and not at all once core's retention swept it.
func TestAPushWithOnlyRefusedFilesLosesItsPlace(t *testing.T) {
	core, u, at, _ := newPushCore(t)
	core.pushes = []registry.Push{{ID: 3, SessionID: sessionB}}
	core.refuse = map[string]bool{"uploads/bad.txt": true}
	dir := t.TempDir()
	bad := of(file(t, dir, "uploads/bad.txt", "bad", false, time.Hour), sessionB)
	good := of(file(t, dir, "uploads/good.txt", "good", false, time.Hour), sessionB)
	pass(t, u, bad, good)
	*at = at.Add(time.Second)
	u.fullAt = *at
	pass(t, u, bad, good)
	if core.last() != (answered{3, 2, 1}) || len(u.asked) != 1 {
		t.Fatalf("answers %v, asked %v", core.answers, u.asked)
	}
	if u.first(bad) || u.rank(bad) != 4 {
		t.Fatal("the refused file still goes ahead of the backfill")
	}
	begins := core.begins
	u.swept = map[string]bool{sessionB: true}
	*at = at.Add(refusedWait)
	pass(t, u, bad, good)
	if core.begins != begins {
		t.Fatalf("begins %v for a swept session", core.begun)
	}
	// A file that can go up gives the session its place back.
	u.swept = nil
	more := of(file(t, dir, "uploads/more.txt", "more", false, time.Hour), sessionB)
	u.answerAsked(context.Background(), []discover.File{bad, good, more})
	if !u.first(more) {
		t.Fatal("a new file of the asked session waits for the backfill")
	}
}
