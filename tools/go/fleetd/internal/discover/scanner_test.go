package discover

import (
	"context"
	"path/filepath"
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
