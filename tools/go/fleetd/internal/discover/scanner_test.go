package discover

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
	"unsafe"
)

// Between full scans the live sessions' files are read again and the ended sessions are
// kept; a new ended session waits for the next full scan.
func TestTheScansBetweenFullScansReadTheLiveOnes(t *testing.T) {
	cfg := t.TempDir()
	proc := t.TempDir()
	tmp := t.TempDir()
	privateTmp(t, tmp)
	write(t, filepath.Join(proc, "100", "stat"), fakeStat(100, "5000"))
	write(t, filepath.Join(cfg, "sessions", "100.json"),
		`{"pid":100,"sessionId":"`+sessionLive+`","cwd":"/work/live","procStart":"5000"}`)
	project := filepath.Join(cfg, "projects", "-work-live")
	write(t, filepath.Join(project, sessionLive+".jsonl"), `{"cwd":"/work/live"}`+"\n")
	write(t, filepath.Join(project, sessionEnded+".jsonl"), `{"cwd":"/work/old"}`+"\n")
	s := NewScanner(Options{ConfigDirs: []string{cfg}, ProcRoot: proc, GitTimeout: time.Second, TmpRoot: tmp, FullEvery: time.Minute})
	at := time.Unix(1_800_000_000, 0)
	s.now = func() time.Time { return at }
	if got := s.Scan(context.Background()); len(got.Rows) != 2 || len(got.Files) != 2 {
		t.Fatalf("first %+v", got)
	}
	write(t, filepath.Join(tmp, "-work-live", sessionLive, "scratchpad", "new.txt"), "new")
	write(t, filepath.Join(project, sessionNext+".jsonl"), `{"cwd":"/work/next"}`+"\n")
	at = at.Add(10 * time.Second)
	got := s.Scan(context.Background())
	if p := paths(got.Files); strings.Join(p, ",") != "aaaaaaaa:scratchpad/new.txt,aaaaaaaa:transcript.jsonl,cccccccc:transcript.jsonl" {
		t.Fatalf("between: %v", p)
	}
	if len(got.Rows) != 2 {
		t.Fatalf("between rows %+v", got.Rows)
	}
	at = at.Add(time.Minute)
	if got := s.Scan(context.Background()); len(got.Rows) != 3 {
		t.Fatalf("full rows %+v", got.Rows)
	}
}

// A session that was live at the last scan and has ended is read at the next one, not at the next
// full scan: its files as it left them, and its row when it began after the last full scan. One
// that left no transcript has no row.
func TestASessionThatJustEndedIsReadAtTheNextScan(t *testing.T) {
	cfg := t.TempDir()
	proc := t.TempDir()
	run := func(pid int, id string) func() {
		p := filepath.Join(cfg, "sessions", fmt.Sprintf("%d.json", pid))
		write(t, filepath.Join(proc, fmt.Sprint(pid), "stat"), fakeStat(pid, "5000"))
		write(t, p, fmt.Sprintf(`{"pid":%d,"sessionId":"%s","cwd":"/work","procStart":"5000"}`, pid, id))
		return func() {
			if err := os.Remove(p); err != nil {
				t.Fatal(err)
			}
		}
	}
	transcript := func(id string) string { return filepath.Join(cfg, "projects", "-work", id+".jsonl") }
	line := `{"cwd":"/work"}` + "\n"
	for _, id := range []string{sessionLive, sessionEnded} {
		write(t, transcript(id), line)
	}
	s := NewScanner(Options{ConfigDirs: []string{cfg}, ProcRoot: proc, GitTimeout: time.Second,
		TmpRoot: filepath.Join(cfg, "no-tmp"), FullEvery: time.Hour})
	at := time.Unix(1_800_000_000, 0)
	s.now = func() time.Time { return at }
	first := s.Scan(context.Background())
	kept := slices.Clone(first.Files)

	ends := []func(){run(100, sessionLive), run(101, sessionNext), run(102, sessionDead)}
	write(t, transcript(sessionNext), line)
	s.Scan(context.Background())
	write(t, transcript(sessionLive), line+line)
	for _, end := range ends {
		end()
	}
	got := s.Scan(context.Background())
	if p := strings.Join(paths(got.Files), ","); p != "aaaaaaaa:transcript.jsonl,cccccccc:transcript.jsonl,dddddddd:transcript.jsonl" {
		t.Fatalf("files %v", p)
	}
	if f := got.Files[0]; f.Live || f.Size != int64(2*len(line)) {
		t.Fatalf("the ended session's transcript is %+v", f)
	}
	if len(got.Rows) != 3 || got.Rows[2].SessionID != sessionNext || got.Rows[2].Live || got.Rows[2].Cwd != "/work" {
		t.Fatalf("rows %+v", got.Rows)
	}
	if !slices.EqualFunc(first.Files, kept, func(a, b File) bool { return a.Path == b.Path && a.Size == b.Size && a.SessionID == b.SessionID }) {
		t.Fatal("an earlier result changed")
	}
}

// A paste that several sessions used is listed once, under the first session the history
// names that has a row, and stays there as the history grows (#8730).
func TestAPasteSeveralSessionsUsedIsListedOnce(t *testing.T) {
	cfg := t.TempDir()
	proc := t.TempDir()
	write(t, filepath.Join(proc, "100", "stat"), fakeStat(100, "5000"))
	write(t, filepath.Join(cfg, "sessions", "100.json"),
		`{"pid":100,"sessionId":"`+sessionLive+`","cwd":"/work/live","procStart":"5000"}`)
	project := filepath.Join(cfg, "projects", "-work")
	write(t, filepath.Join(project, sessionLive+".jsonl"), `{"cwd":"/work/live"}`+"\n")
	write(t, filepath.Join(project, sessionEnded+".jsonl"), `{"cwd":"/work/old"}`+"\n")
	write(t, filepath.Join(cfg, "paste-cache", "6819649f3304dcea.txt"), "pasted")
	entry := func(session string) string {
		return `{"pastedContents":{"1":{"contentHash":"6819649f3304dcea"}},"sessionId":"` + session + `"}` + "\n"
	}
	// The first session the history names has no row on this machine.
	write(t, filepath.Join(cfg, "history.jsonl"), entry(sessionNext)+entry(sessionEnded))
	s := NewScanner(Options{ConfigDirs: []string{cfg}, ProcRoot: proc, GitTimeout: time.Second, TmpRoot: filepath.Join(cfg, "no-tmp")})
	pastes := func(got Result) string {
		var out []string
		for _, p := range paths(got.Files) {
			if strings.Contains(p, "paste-cache") {
				out = append(out, p)
			}
		}
		return strings.Join(out, ",")
	}
	if got := pastes(s.Scan(context.Background())); got != "cccccccc:paste-cache/6819649f3304dcea.txt" {
		t.Fatalf("first scan: %v", got)
	}
	write(t, filepath.Join(cfg, "history.jsonl"), entry(sessionNext)+entry(sessionEnded)+entry(sessionLive))
	got := s.Scan(context.Background())
	if p := pastes(got); p != "cccccccc:paste-cache/6819649f3304dcea.txt" {
		t.Fatalf("after a later session used it: %v", p)
	}
	// Each session with a row that used it is named, so the uploader keeps the paste under
	// the one core holds it under.
	for _, f := range got.Files {
		if strings.Contains(f.Path, "paste-cache") && !slices.Equal(f.Sessions, []string{sessionEnded, sessionLive}) {
			t.Fatalf("the paste's sessions are %v", f.Sessions)
		}
	}
}

// A skipped file that is gone is forgotten at the next full scan, so the set of skipped
// paths does not grow for good (#8730).
func TestASkippedFileThatIsGoneIsForgotten(t *testing.T) {
	s, tmp, _, _ := symlinkScan(t)
	big := filepath.Join(tmp, "-work", sessionLive, "scratchpad", "big.bin")
	write(t, big, strings.Repeat("x", 2048))
	at := time.Unix(1_800_000_000, 0)
	s.now = func() time.Time { return at }
	s.Scan(context.Background())
	if !s.skipped[big] {
		t.Fatalf("not skipped: %v", s.skipped)
	}
	if err := os.Remove(big); err != nil {
		t.Fatal(err)
	}
	at = at.Add(s.o.FullEvery)
	s.Scan(context.Background())
	if s.skipped[big] {
		t.Fatal("a gone file is still in skipped")
	}
}

// A scan between full scans copies the ended sessions' rows and files once, into slices of
// their final size, and builds no map of them (#9659: on a machine with a long history the
// rebuild allocated about 4 MB/s).
func TestAScanBetweenFullScansCopiesTheEndedSessionsOnce(t *testing.T) {
	cfg := t.TempDir()
	project := filepath.Join(cfg, "projects", "-work")
	const sessions = 2000
	for i := range sessions {
		id := fmt.Sprintf("%08x-0000-4000-8000-000000000000", i)
		write(t, filepath.Join(project, id+".jsonl"), `{"cwd":"/work/old"}`+"\n")
	}
	s := NewScanner(Options{ConfigDirs: []string{cfg}, ProcRoot: t.TempDir(), GitTimeout: time.Second,
		TmpRoot: filepath.Join(cfg, "no-tmp"), FullEvery: time.Hour})
	at := time.Unix(1_800_000_000, 0)
	s.now = func() time.Time { return at }
	if got := s.Scan(context.Background()); len(got.Rows) != sessions || len(got.Files) != sessions {
		t.Fatalf("full scan: %d rows, %d files", len(got.Rows), len(got.Files))
	}
	at = at.Add(10 * time.Second)
	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	got := s.Scan(context.Background())
	runtime.ReadMemStats(&after)
	if len(got.Rows) != sessions || len(got.Files) != sessions {
		t.Fatalf("between: %d rows, %d files", len(got.Rows), len(got.Files))
	}
	copies := uint64(sessions) * uint64(unsafe.Sizeof(Row{})+unsafe.Sizeof(File{}))
	if used := after.TotalAlloc - before.TotalAlloc; used > copies+copies/4+64<<10 {
		t.Fatalf("a scan between full scans allocated %d bytes for %d bytes of rows and files", used, copies)
	}
}

// A growing transcript's end is read from the last line end read before, not a whole tail
// window each time (#9659), and a continued-in entry in the new lines is still found.
func TestAGrowingTranscriptsEndIsReadOnce(t *testing.T) {
	path := filepath.Join(t.TempDir(), sessionLive+".jsonl")
	write(t, path, `{"cwd":"/work"}`+"\n"+strings.Repeat(`{"type":"user","message":"`+strings.Repeat("x", 1000)+`"}`+"\n", 200))
	s := NewScanner(Options{})
	st, err := os.Lstat(path)
	if err != nil {
		t.Fatal(err)
	}
	s.head(path, st)
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString(`{"type":"continued-in","continuedInSessionId":"` + sessionNext + `"}` + "\n"); err != nil {
		t.Fatal(err)
	}
	f.Close()
	if st, err = os.Lstat(path); err != nil {
		t.Fatal(err)
	}
	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	h := s.head(path, st)
	runtime.ReadMemStats(&after)
	if h.continuedIn != sessionNext {
		t.Fatalf("continued in %q", h.continuedIn)
	}
	if used := after.TotalAlloc - before.TotalAlloc; used > 16<<10 {
		t.Fatalf("reading one new line allocated %d bytes", used)
	}
}
