package discover

import (
	"context"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"
)

const (
	sessionEnded = "cccccccc-3333-4333-8333-333333333333"
	sessionNext  = "dddddddd-4444-4444-8444-444444444444"
)

func paths(files []File) []string {
	var out []string
	for _, f := range files {
		out = append(out, f.SessionID[:8]+":"+f.Path)
	}
	sort.Strings(out)
	return out
}

// #8612: every session on the machine, not only the live ones, and every file of each.
func TestScanFindsEndedSessionsAndTheirFiles(t *testing.T) {
	cfg := t.TempDir()
	proc := t.TempDir()
	tmp := t.TempDir()
	write(t, filepath.Join(proc, "100", "stat"), fakeStat(100, "5000"))
	write(t, filepath.Join(cfg, "sessions", "100.json"),
		`{"pid":100,"sessionId":"`+sessionLive+`","cwd":"/work/live","procStart":"5000"}`)
	project := filepath.Join(cfg, "projects", "-work-old")
	write(t, filepath.Join(project, sessionLive+".jsonl"), `{"type":"user","cwd":"/work/live"}`+"\n")
	// An ended session: its cwd, version and branch come from its transcript's head, and the
	// session it continued in from a continued-in entry near its end.
	write(t, filepath.Join(project, sessionEnded+".jsonl"),
		`{"type":"summary"}`+"\n"+
			`{"type":"user","cwd":"/work/old","version":"2.1.332","gitBranch":"main","sessionId":"`+sessionEnded+`"}`+"\n"+
			`{"type":"continued-in","sessionId":"`+sessionEnded+`","continuedInSessionId":"`+sessionNext+`"}`+"\n")
	write(t, filepath.Join(project, sessionEnded, "subagents", "agent-a1b2c3.jsonl"), `{"agentId":"a1b2c3"}`+"\n")
	write(t, filepath.Join(project, sessionEnded, "subagents", "agent-a1b2c3.meta.json"), `{}`)
	write(t, filepath.Join(project, "not-a-session.jsonl"), "{}\n")
	// Pasted uploads, a paste the history names, a scratchpad and a task output.
	write(t, filepath.Join(cfg, "uploads", sessionEnded, "0deb3e38-image.png"), "png")
	write(t, filepath.Join(cfg, "paste-cache", "6819649f3304dcea.txt"), "pasted")
	write(t, filepath.Join(cfg, "paste-cache", "0000000000000000.txt"), "nobody's")
	write(t, filepath.Join(cfg, "paste-cache", "NOT-A-HASH.txt"), "not a paste name")
	write(t, filepath.Join(cfg, "history.jsonl"),
		`{"display":"x","pastedContents":{"1":{"id":1,"type":"text","contentHash":"6819649f3304dcea"},"2":{"id":2,"type":"text","contentHash":"NOT-A-HASH"}},"sessionId":"`+sessionEnded+`"}`+"\n")
	write(t, filepath.Join(cfg, "file-history", sessionEnded, "x@v1"), "never")
	write(t, filepath.Join(tmp, "-work-live", sessionLive, "scratchpad", "notes.txt"), "scratch")
	write(t, filepath.Join(tmp, "-work-live", sessionLive, "tasks", "b1.output"), "out")
	// A symlink out of the dir and a file past the cap are skipped.
	if err := os.Symlink("/etc/hostname", filepath.Join(tmp, "-work-live", sessionLive, "scratchpad", "link")); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(tmp, "-work-live", sessionLive, "scratchpad", "big.bin"), strings.Repeat("x", 2048))

	s := NewScanner(Options{ConfigDirs: []string{cfg}, ProcRoot: proc, GitTimeout: time.Second, TmpRoot: tmp, FileMax: 1024})
	got := s.Scan(context.Background())
	if len(got.Rows) != 2 {
		t.Fatalf("rows %+v", got.Rows)
	}
	live, ended := got.Rows[0], got.Rows[1]
	if live.SessionID != sessionLive || !live.Live || live.PID != 100 {
		t.Fatalf("live %+v", live)
	}
	want := Row{SessionID: sessionEnded, ConfigDir: cfg, Cwd: "/work/old", CCVersion: "2.1.332", GitBranch: "main",
		TranscriptPath: filepath.Join(project, sessionEnded+".jsonl"), ContinuedIn: sessionNext}
	if ended != want {
		t.Fatalf("ended\n%+v\nwant\n%+v", ended, want)
	}
	wantFiles := []string{
		"aaaaaaaa:scratchpad/notes.txt", "aaaaaaaa:tasks/b1.output", "aaaaaaaa:transcript.jsonl",
		"cccccccc:paste-cache/6819649f3304dcea.txt", "cccccccc:subagents/agent-a1b2c3.jsonl",
		"cccccccc:transcript.jsonl", "cccccccc:uploads/0deb3e38-image.png",
	}
	if p := paths(got.Files); strings.Join(p, ",") != strings.Join(wantFiles, ",") {
		t.Fatalf("files\n%v\nwant\n%v", p, wantFiles)
	}
	for _, f := range got.Files {
		switch f.Path {
		case "uploads/0deb3e38-image.png":
			if f.MediaType != "image/png" || f.Transcript {
				t.Errorf("%+v", f)
			}
		case "transcript.jsonl", "subagents/agent-a1b2c3.jsonl":
			if !f.Transcript {
				t.Errorf("%+v", f)
			}
		}
		if f.SessionID == sessionLive && !f.Live || f.SessionID == sessionEnded && f.Live {
			t.Errorf("liveness %+v", f)
		}
	}
	// A second scan reads the same, from what it kept.
	if again := s.Scan(context.Background()); len(again.Rows) != 2 || again.Rows[1] != want {
		t.Fatalf("again %+v", again.Rows)
	}
}
