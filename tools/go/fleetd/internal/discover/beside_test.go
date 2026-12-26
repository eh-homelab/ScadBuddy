package discover

import (
	"context"
	"maps"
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
		"aaaaaaaa:tasks/-work-x/b1.output", "aaaaaaaa:tasks/-work-y/b1.output", "aaaaaaaa:tool-results/toolu_02.txt",
		"cccccccc:images/1.png", "cccccccc:images/2.png", "cccccccc:mcp-tasks/t1.json",
		"cccccccc:plans/calm-blue-fox-agent-a1.md", "cccccccc:plans/calm-blue-fox.md",
		"cccccccc:remote-control/"+sessionEnded+".jsonl", "cccccccc:remote-control/bridge-transcript-cse_01Abc.jsonl",
		"cccccccc:set-aside/"+sessionEnded+".jsonl.superseded-1766620800000",
		"cccccccc:set-aside/"+sessionEnded+".orphaned-20261225T000000Z-ab.jsonl",
		"cccccccc:task-lists/"+sessionEnded+"/1.json", "cccccccc:task-lists/session-cccccccc/1.json",
		"cccccccc:tool-results/toolu_01.txt")

	// Each of the two outputs of one name is sent, under a path of its own.
	res := s.Scan(context.Background())
	for path, slug := range map[string]string{"tasks/-work-x/b1.output": "-work-x", "tasks/-work-y/b1.output": "-work-y"} {
		i := slices.IndexFunc(res.Files, func(f File) bool { return f.SessionID == sessionLive && f.Path == path })
		if want := filepath.Join(tmp, slug, sessionLive, "tasks", "b1.output"); i < 0 || res.Files[i].Abs != want {
			t.Fatalf("%s is not %s in %v", path, want, res.Files)
		}
	}
	if len(res.Unsendable) != 0 {
		t.Fatalf("unsendable %v", res.Unsendable)
	}

	// With the path by the project taken too, the file is counted as one that is not sent.
	write(t, filepath.Join(tmp, "-work-x", sessionLive, "tasks", "-work-y", "b1.output"), "a dir of that name")
	if got := s.Scan(context.Background()).Unsendable; got[sessionLive] != 1 || got[sessionEnded] != 0 {
		t.Fatalf("unsendable %v", got)
	}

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

// A project whose dir is read first can come after the other one's file went up: core holds that file under
// the plain path, and a file that took the path over could be older than it and never be sent.
func TestAFileNeverTakesThePathOfAnotherProjects(t *testing.T) {
	s, _, tmp, _ := besideScan(t)
	output := func(slug string) string { return filepath.Join(tmp, slug, sessionLive, "tasks", "b1.output") }
	sent := func(want map[string]string) {
		t.Helper()
		s.FullNext()
		got := map[string]string{}
		for _, f := range s.Scan(context.Background()).Files {
			if strings.HasPrefix(f.Path, "tasks/") {
				got[f.Path] = f.Abs
			}
		}
		if !maps.Equal(got, want) {
			t.Fatalf("%v, want %v", got, want)
		}
	}
	write(t, output("-work-y"), "y")
	sent(map[string]string{"tasks/b1.output": output("-work-y")})
	write(t, output("-work-x"), "x")
	sent(map[string]string{"tasks/-work-x/b1.output": output("-work-x"), "tasks/-work-y/b1.output": output("-work-y")})
}

// Which session has the project's memory is read at a full scan: one that began since has none of it yet.
func TestTheProjectsMemoryMovesAtAFullScan(t *testing.T) {
	s, cfg, _, project := besideScan(t)
	write(t, filepath.Join(project, "memory", "MEMORY.md"), "- notes")
	with := func(want string) {
		t.Helper()
		var got []string
		for _, f := range s.Scan(context.Background()).Files {
			if f.Path == "memory/MEMORY.md" {
				got = append(got, f.SessionID)
			}
		}
		if !slices.Equal(got, []string{want}) {
			t.Fatalf("the memory is with %v, want %s", got, want)
		}
	}
	with(sessionLive)
	write(t, filepath.Join(s.o.ProcRoot, "200", "stat"), fakeStat(200, "6000"))
	write(t, filepath.Join(cfg, "sessions", "200.json"),
		`{"pid":200,"sessionId":"`+sessionDead+`","cwd":"/work/x","procStart":"6000"}`)
	path := filepath.Join(project, sessionDead+".jsonl")
	write(t, path, `{"type":"user","cwd":"/work/x"}`+"\n")
	later := time.Now().Add(time.Hour)
	if err := os.Chtimes(path, later, later); err != nil {
		t.Fatal(err)
	}
	with(sessionLive)
	if _, ok := s.live[sessionDead]; !ok {
		t.Fatal("the scan did not find the new session")
	}
	s.FullNext()
	with(sessionDead)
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
