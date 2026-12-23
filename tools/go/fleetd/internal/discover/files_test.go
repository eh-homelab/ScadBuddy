package discover

import (
	"context"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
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

	privateTmp(t, tmp)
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

// symlinkScan is a config dir with a live session and an ended one, and a TmpRoot. It
// answers the scanner, the TmpRoot, a dir outside both that holds secrets, and the config dir.
func symlinkScan(t *testing.T) (*Scanner, string, string, string) {
	t.Helper()
	cfg, proc, tmp, outside := t.TempDir(), t.TempDir(), t.TempDir(), t.TempDir()
	write(t, filepath.Join(proc, "100", "stat"), fakeStat(100, "5000"))
	write(t, filepath.Join(cfg, "sessions", "100.json"),
		`{"pid":100,"sessionId":"`+sessionLive+`","cwd":"/work/live","procStart":"5000"}`)
	project := filepath.Join(cfg, "projects", "-work")
	write(t, filepath.Join(project, sessionLive+".jsonl"), `{"type":"user","cwd":"/work/live"}`+"\n")
	write(t, filepath.Join(project, sessionEnded+".jsonl"), `{"type":"user","cwd":"/work/old"}`+"\n")
	write(t, filepath.Join(outside, "id_ed25519"), "secret")
	write(t, filepath.Join(outside, "scratchpad", "id_ed25519"), "secret")
	write(t, filepath.Join(outside, sessionEnded, "scratchpad", "id_ed25519"), "secret")
	if err := os.MkdirAll(filepath.Join(tmp, "-work"), 0o700); err != nil {
		t.Fatal(err)
	}
	privateTmp(t, tmp)
	s := NewScanner(Options{ConfigDirs: []string{cfg}, ProcRoot: proc, GitTimeout: time.Second, TmpRoot: tmp, FileMax: 1024})
	return s, tmp, outside, cfg
}

// privateTmp gives a test's TmpRoot the mode the scanner requires, as Claude Code's own
// /tmp/claude-<uid> has.
func privateTmp(t *testing.T, tmp string) {
	t.Helper()
	if err := os.Chmod(tmp, 0o700); err != nil {
		t.Fatal(err)
	}
}

func symlink(t *testing.T, target, link string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(link), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
}

// noneOutside fails on any file but a transcript.
func noneOutside(t *testing.T, got Result) {
	t.Helper()
	for _, f := range got.Files {
		if f.Path != "transcript.jsonl" {
			t.Errorf("uploaded %s from %s", f.Path, f.Abs)
		}
	}
}

// Installed packages are left out at any depth, and are not counted as files core takes none
// like; a file of that name is a file.
func TestScanLeavesOutNodeModules(t *testing.T) {
	s, tmp, _, _ := symlinkScan(t)
	pad := filepath.Join(tmp, "-work", sessionLive, "scratchpad")
	write(t, filepath.Join(pad, "app", "index.js"), "mine")
	write(t, filepath.Join(pad, "node_modules", "left-pad", "index.js"), "theirs")
	write(t, filepath.Join(pad, "app", "node_modules", "left-pad", "big.js"), strings.Repeat("x", 2048))
	write(t, filepath.Join(pad, "notes", "node_modules"), "a file")
	got := s.Scan(context.Background())
	var pads []string
	for _, f := range got.Files {
		if strings.HasPrefix(f.Path, "scratchpad/") {
			pads = append(pads, f.Path)
		}
	}
	sort.Strings(pads)
	if want := "scratchpad/app/index.js,scratchpad/notes/node_modules"; strings.Join(pads, ",") != want {
		t.Fatalf("files %v, want %s", pads, want)
	}
	if n := got.Unsendable[sessionLive]; n != 0 {
		t.Fatalf("%d unsendable files", n)
	}
}

// A walk root that is a symlink (scratchpad, tasks, uploads/<session>) is not walked.
func TestScanRefusesASymlinkedWalkRoot(t *testing.T) {
	s, tmp, outside, cfg := symlinkScan(t)
	for _, id := range []string{sessionLive, sessionEnded} {
		symlink(t, outside, filepath.Join(tmp, "-work", id, "scratchpad"))
		symlink(t, outside, filepath.Join(tmp, "-work", id, "tasks"))
		symlink(t, outside, filepath.Join(cfg, "uploads", id))
	}
	noneOutside(t, s.Scan(context.Background()))
}

// A <slug>/<session> dir or a <slug> dir that is a symlink is not walked.
func TestScanRefusesASymlinkedSessionDir(t *testing.T) {
	s, tmp, outside, _ := symlinkScan(t)
	symlink(t, outside, filepath.Join(tmp, "-work", sessionLive))
	symlink(t, outside, filepath.Join(tmp, "-other"))
	noneOutside(t, s.Scan(context.Background()))
}

// A symlinked uploads/ dir is not walked.
func TestScanRefusesASymlinkedUploadsDir(t *testing.T) {
	s, _, outside, cfg := symlinkScan(t)
	write(t, filepath.Join(outside, "up", sessionEnded, "x.png"), "secret")
	symlink(t, filepath.Join(outside, "up"), filepath.Join(cfg, "uploads"))
	noneOutside(t, s.Scan(context.Background()))
}

// A TmpRoot that another user could write to, or that is a symlink, gives no tmp files.
func TestScanRefusesAnOpenTmpRoot(t *testing.T) {
	s, tmp, _, _ := symlinkScan(t)
	write(t, filepath.Join(tmp, "-work", sessionLive, "scratchpad", "notes.txt"), "scratch")
	write(t, filepath.Join(tmp, "-work", sessionEnded, "tasks", "b1.output"), "out")
	if err := os.Chmod(tmp, 0o777); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(tmp, 0o700) })
	noneOutside(t, s.Scan(context.Background()))

	if err := os.Chmod(tmp, 0o700); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(t.TempDir(), "claude-link")
	symlink(t, tmp, link)
	s.o.TmpRoot = link
	s.lastFull = time.Time{}
	s.places = map[string]place{}
	noneOutside(t, s.Scan(context.Background()))

	// The same tree at mode 0700 is scanned.
	s.o.TmpRoot = tmp
	s.lastFull = time.Time{}
	s.places = map[string]place{}
	got := strings.Join(paths(s.Scan(context.Background()).Files), ",")
	if !strings.Contains(got, "scratchpad/notes.txt") || !strings.Contains(got, "tasks/b1.output") {
		t.Fatalf("files %v", got)
	}
}

// Open reads a file under its root, and refuses one whose path became a symlink after the
// scan, and a file that is not regular.
func TestOpenRefusesASymlinkAfterTheScan(t *testing.T) {
	root, outside := t.TempDir(), t.TempDir()
	write(t, filepath.Join(outside, "notes.txt"), "secret")
	write(t, filepath.Join(root, "-work", sessionLive, "scratchpad", "notes.txt"), "mine")
	f := File{Root: root, Abs: filepath.Join(root, "-work", sessionLive, "scratchpad", "notes.txt")}
	h, err := Open(f)
	if err != nil {
		t.Fatal(err)
	}
	_ = h.Close()
	if err := os.Remove(f.Abs); err != nil {
		t.Fatal(err)
	}
	symlink(t, filepath.Join(outside, "notes.txt"), f.Abs)
	if h, err := Open(f); err == nil {
		_ = h.Close()
		t.Fatal("opened a symlinked file")
	}
	if err := os.RemoveAll(filepath.Join(root, "-work", sessionLive, "scratchpad")); err != nil {
		t.Fatal(err)
	}
	symlink(t, outside, filepath.Join(root, "-work", sessionLive, "scratchpad"))
	if h, err := Open(f); err == nil {
		_ = h.Close()
		t.Fatal("opened through a symlinked dir")
	}
	fifo := File{Root: root, Abs: filepath.Join(root, "fifo")}
	if err := syscall.Mkfifo(fifo.Abs, 0o600); err != nil {
		t.Fatal(err)
	}
	if h, err := Open(fifo); err == nil {
		_ = h.Close()
		t.Fatal("opened a fifo")
	}
}

// FullNext makes the next scan a full one, and a scan says when the last full one was and which
// sessions have files core takes none like (#11410).
func TestAScanSaysWhatItCannotSend(t *testing.T) {
	dir, tmp := t.TempDir(), t.TempDir()
	if err := os.Chmod(tmp, 0o700); err != nil {
		t.Fatal(err)
	}
	const id = "aaaaaaaa-1111-4111-8111-111111111111"
	write := func(path, body string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write(filepath.Join(dir, "projects", "-p", id+".jsonl"), "{\"cwd\":\"/p\"}\n")
	pad := filepath.Join(tmp, "-p", id, "scratchpad")
	write(filepath.Join(pad, "ok.txt"), "ok")
	write(filepath.Join(pad, "large.bin"), strings.Repeat("x", 32))
	write(filepath.Join(pad, "bad\tname"), "x")
	s := NewScanner(Options{ConfigDirs: []string{dir}, ProcRoot: t.TempDir(), TmpRoot: tmp, FileMax: 20})
	at := time.Unix(1_800_000_000, 0)
	s.now = func() time.Time { return at }
	got := s.Scan(context.Background())
	if len(got.Files) != 2 || got.Unsendable[id] != 2 || !got.FullAt.Equal(at) {
		t.Fatalf("files %v, unsendable %v, full at %v", got.Files, got.Unsendable, got.FullAt)
	}
	write(filepath.Join(pad, "late.txt"), "late")
	if err := os.Remove(filepath.Join(pad, "large.bin")); err != nil {
		t.Fatal(err)
	}
	first := at
	at = at.Add(time.Second)
	if got = s.Scan(context.Background()); len(got.Files) != 2 || got.Unsendable[id] != 2 || !got.FullAt.Equal(first) {
		t.Fatalf("a scan between: files %v, unsendable %v, full at %v", got.Files, got.Unsendable, got.FullAt)
	}
	s.FullNext()
	if got = s.Scan(context.Background()); len(got.Files) != 3 || got.Unsendable[id] != 1 || !got.FullAt.Equal(at) {
		t.Fatalf("after FullNext: files %v, unsendable %v, full at %v", got.Files, got.Unsendable, got.FullAt)
	}
}
