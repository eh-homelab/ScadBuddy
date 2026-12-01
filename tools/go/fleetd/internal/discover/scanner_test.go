package discover

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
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
