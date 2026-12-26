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

// besideScan is a machine with a live session and an ended one of one project, whose dir is the last answer.
func besideScan(t *testing.T) (s *Scanner, cfg, tmp, project string) {
	t.Helper()
	cfg, proc, tmp := t.TempDir(), t.TempDir(), t.TempDir()
	write(t, filepath.Join(proc, "100", "stat"), fakeStat(100, "5000"))
	write(t, filepath.Join(cfg, "sessions", "100.json"),
		`{"pid":100,"sessionId":"`+sessionLive+`","cwd":"/work/x","procStart":"5000"}`)
	project = filepath.Join(cfg, "projects", "-work-x")
	write(t, filepath.Join(project, sessionLive+".jsonl"), `{"type":"user","cwd":"/work/x"}`+"\n")
	write(t, filepath.Join(project, sessionEnded+".jsonl"), `{"type":"user","cwd":"/work/x","slug":"old-name"}`+"\n"+
		`{"type":"assistant","slug":"calm-blue-fox"}`+"\n"+`{"type":"user","slug":"../x","message":"the \"slug\" of it"}`+"\n")
	at := time.Now().Add(-time.Hour)
	if err := os.Chtimes(filepath.Join(project, sessionEnded+".jsonl"), at, at); err != nil {
		t.Fatal(err)
	}
	privateTmp(t, tmp)
	return NewScanner(Options{ConfigDirs: []string{cfg}, ProcRoot: proc, GitTimeout: time.Second, TmpRoot: tmp, FileMax: 1024}), cfg, tmp, project
}

func scanned(t *testing.T, s *Scanner, want ...string) {
	t.Helper()
	s.FullNext()
	got := slices.DeleteFunc(paths(s.Scan(context.Background()).Files), func(p string) bool { return strings.HasSuffix(p, ":transcript.jsonl") })
	slices.Sort(want)
	if !slices.Equal(got, want) {
		t.Fatalf("files\n%v\nwant\n%v", got, want)
	}
}

// #11880: what Claude Code keeps of a session beside its transcript, and in its config dir.
func TestScanFindsTheFilesKeptBesideASession(t *testing.T) {
	s, cfg, tmp, project := besideScan(t)
	own := filepath.Join(project, sessionEnded)
	write(t, filepath.Join(own, "tool-results", "toolu_01.txt"), "large")
	write(t, filepath.Join(own, "mcp-tasks", "t1.json"), "{}")
	write(t, filepath.Join(own, "remote-control", sessionEnded+".jsonl"), "{}\n")
	write(t, filepath.Join(project, sessionLive, "tool-results", "toolu_02.txt"), "large")
	write(t, filepath.Join(project, sessionLive, "remote-control", sessionLive+".jsonl"), "{}\n") // it still runs
	for name, id := range map[string]string{"bridge-transcript-cse_01Abc": sessionEnded, "bridge-transcript-cse_02Def": sessionLive,
		"bridge-transcript-cse_03Ghi": "none", "other": sessionEnded} {
		write(t, filepath.Join(cfg, "child-logs", name+".jsonl"), `{"type":"remote_control_start_mode"}`+"\n"+`{"type":"system","session_id":"`+id+`"}`+"\n")
	}
	write(t, filepath.Join(project, sessionEnded+".orphaned-20261225T000000Z-ab.jsonl"), "{}\n")
	write(t, filepath.Join(project, sessionEnded+".jsonl.superseded-1766620800000"), "{}\n")
	write(t, filepath.Join(project, "memory", "MEMORY.md"), "- notes")
	write(t, filepath.Join(project, "memory", "topics", "go.md"), "go")
	for _, name := range []string{"calm-blue-fox.md", "calm-blue-fox-agent-a1.md", "calm-blue-foxes.md", "old-name.md"} {
		write(t, filepath.Join(cfg, "plans", name), "# plan")
	}
	write(t, filepath.Join(cfg, "tasks", sessionEnded, "1.json"), "{}")
	write(t, filepath.Join(cfg, "tasks", "session-"+sessionEnded[:8], "1.json"), "{}")
	write(t, filepath.Join(cfg, "tasks", "a-shared-list", "1.json"), "{}")
	write(t, filepath.Join(cfg, "image-cache", sessionEnded, "1.png"), "png")
	write(t, filepath.Join(tmp, "-work-x", sessionEnded, "images", "2.png"), "png")
	// A session that ran in two projects has two dirs.
	write(t, filepath.Join(tmp, "-work-x", sessionLive, "tasks", "b1.output"), "out")
	write(t, filepath.Join(tmp, "-work-y", sessionLive, "scratchpad", "notes.txt"), "scratch")
	write(t, filepath.Join(tmp, "-work-y", sessionLive, "tasks", "b1.output"), "of the other dir")

	scanned(t, s, "aaaaaaaa:memory/MEMORY.md", "aaaaaaaa:memory/topics/go.md", "aaaaaaaa:scratchpad/notes.txt",
		"aaaaaaaa:tasks/b1.output", "aaaaaaaa:tool-results/toolu_02.txt",
		"cccccccc:images/1.png", "cccccccc:images/2.png", "cccccccc:mcp-tasks/t1.json",
		"cccccccc:plans/calm-blue-fox-agent-a1.md", "cccccccc:plans/calm-blue-fox.md",
		"cccccccc:remote-control/"+sessionEnded+".jsonl", "cccccccc:remote-control/bridge-transcript-cse_01Abc.jsonl",
		"cccccccc:set-aside/"+sessionEnded+".jsonl.superseded-1766620800000",
		"cccccccc:set-aside/"+sessionEnded+".orphaned-20261225T000000Z-ab.jsonl",
		"cccccccc:task-lists/"+sessionEnded+"/1.json", "cccccccc:task-lists/session-cccccccc/1.json",
		"cccccccc:tool-results/toolu_01.txt")

	// The project's memory goes with the session whose transcript changed last.
	later := time.Now().Add(time.Hour)
	if err := os.Chtimes(filepath.Join(project, sessionEnded+".jsonl"), later, later); err != nil {
		t.Fatal(err)
	}
	s.FullNext()
	got := paths(s.Scan(context.Background()).Files)
	if !slices.Contains(got, "cccccccc:memory/MEMORY.md") || slices.Contains(got, "aaaaaaaa:memory/MEMORY.md") {
		t.Fatalf("files %v", got)
	}
}

// Nothing is read through a symlink, and a file past the limit counts as one that is not sent.
func TestTheFilesBesideASessionKeepTheLimits(t *testing.T) {
	s, cfg, _, project := besideScan(t)
	outside := t.TempDir()
	write(t, filepath.Join(outside, "tool-results", "secret.txt"), "secret")
	write(t, filepath.Join(outside, "calm-blue-fox.md"), "secret")
	write(t, filepath.Join(outside, sessionEnded, "1.json"), "secret")
	for link, to := range map[string]string{
		filepath.Join(project, sessionEnded):                       outside,
		filepath.Join(project, "memory"):                           outside,
		filepath.Join(project, sessionEnded+".orphaned-1-a.jsonl"): filepath.Join(outside, "calm-blue-fox.md"),
		filepath.Join(cfg, "plans"):                                outside,
		filepath.Join(cfg, "tasks"):                                outside,
		filepath.Join(cfg, "image-cache"):                          outside,
		filepath.Join(cfg, "child-logs"):                           outside,
	} {
		if err := os.Symlink(to, link); err != nil {
			t.Fatal(err)
		}
	}
	write(t, filepath.Join(project, sessionEnded+".jsonl.superseded-2"), strings.Repeat("x", 2048))
	write(t, filepath.Join(project, sessionLive, "tool-results", "big.txt"), strings.Repeat("x", 2048))
	scanned(t, s)
	got := s.Scan(context.Background()).Unsendable
	if got[sessionEnded] != 1 || got[sessionLive] != 1 {
		t.Fatalf("unsendable %v", got)
	}
}
