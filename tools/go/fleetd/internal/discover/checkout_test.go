package discover

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// gitIn runs git in dir with none of this machine's config.
func gitIn(t *testing.T, dir string, args ...string) {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("no git")
	}
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	cmd.Env = append(os.Environ(), "HOME="+t.TempDir(), "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null",
		"GIT_AUTHOR_NAME=t", "GIT_AUTHOR_EMAIL=t@example.com", "GIT_COMMITTER_NAME=t", "GIT_COMMITTER_EMAIL=t@example.com")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
}

// pushedRepo makes a repo at dir with one commit of files, which its remote has.
func pushedRepo(t *testing.T, dir string, files ...string) {
	t.Helper()
	for _, f := range files {
		write(t, filepath.Join(dir, f), "pushed "+f)
	}
	gitIn(t, dir, "init", "-q", "-b", "main")
	gitIn(t, dir, "remote", "add", "origin", "https://github.com/o/r.git")
	gitIn(t, dir, "add", "-A")
	gitIn(t, dir, "commit", "-q", "-m", "one")
	gitIn(t, dir, "update-ref", "refs/remotes/origin/main", "HEAD")
}

// listed is the live session's files under prefix, without those in a .git.
func listed(s *Scanner, prefix string) string {
	var out []string
	for _, f := range s.Scan(context.Background()).Files {
		rel, ok := strings.CutPrefix(f.Path, prefix+"/")
		if ok && f.SessionID == sessionLive && !slices.Contains(strings.Split(rel, "/"), ".git") {
			out = append(out, rel)
		}
	}
	return strings.Join(out, " ")
}

func padOf(tmp string) string { return filepath.Join(tmp, "-work", sessionLive, "scratchpad") }

func TestScanLeavesOutWhatARemoteHas(t *testing.T) {
	s, tmp, _, _ := symlinkScan(t)
	s.o.FileMax = DefaultFileMax // git's own hooks are past the small one
	repo := filepath.Join(padOf(tmp), "r")
	pushedRepo(t, repo, "same.go", "sub/same.go", "changed.go", "staged.go", "committed.go", ".gitignore", "1/2/3/4/5/6/7/8/9/deep.go")
	write(t, filepath.Join(repo, ".gitignore"), "ignored.log")
	write(t, filepath.Join(repo, "committed.go"), "mine")
	gitIn(t, repo, "add", "-A")
	gitIn(t, repo, "commit", "-q", "-m", "not pushed")
	write(t, filepath.Join(repo, "staged.go"), "mine")
	gitIn(t, repo, "add", "-A")
	write(t, filepath.Join(repo, "changed.go"), "mine")
	write(t, filepath.Join(repo, "new.go"), "mine")
	write(t, filepath.Join(repo, "ignored.log"), "mine")
	want := ".gitignore changed.go committed.go ignored.log new.go staged.go"
	if got := listed(s, "scratchpad/r"); got != want {
		t.Fatalf("listed %q, want %q", got, want)
	}
	if n := s.unsendable[sessionLive]; n != 0 {
		t.Fatalf("%d unsendable: the deep dir holds only files the remote has", n)
	}
	// A change with no git command is seen at the next scan.
	write(t, filepath.Join(repo, "same.go"), "changed")
	if got := listed(s, "scratchpad/r"); got != want[:len(want)-len("staged.go")]+"same.go staged.go" {
		t.Fatalf("listed %q after a change", got)
	}
	// A push changes neither HEAD nor the index.
	gitIn(t, repo, "add", "-A")
	gitIn(t, repo, "commit", "-q", "-m", "all")
	listed(s, "scratchpad/r")
	gitIn(t, repo, "update-ref", "refs/remotes/origin/main", "HEAD")
	s.now = func() time.Time { return time.Now().Add(checkoutFor + time.Minute) }
	if got := listed(s, "scratchpad/r"); got != "ignored.log" {
		t.Fatalf("listed %q after the push", got)
	}
}

// A worktree of a repo elsewhere on the machine is a checkout too.
func TestScanLeavesOutAWorktreesPushedFiles(t *testing.T) {
	s, tmp, _, _ := symlinkScan(t)
	repo := t.TempDir()
	pushedRepo(t, repo, "a.go", "b.go")
	tree := filepath.Join(padOf(tmp), "wt")
	gitIn(t, repo, "worktree", "add", "-q", "--detach", tree)
	write(t, filepath.Join(tree, "b.go"), "mine")
	if got := listed(s, "scratchpad/wt"); got != "b.go" {
		t.Fatalf("listed %q", got)
	}
}

// Nothing says that another machine has the files of a repo with no remote, or with one here.
func TestScanKeepsARepoNoOtherMachineHas(t *testing.T) {
	s, tmp, _, _ := symlinkScan(t)
	for name, change := range map[string][]string{
		"none":    {"remote", "remove", "origin"},
		"local":   {"remote", "set-url", "origin", "/srv/r"},
		"unknown": {"update-ref", "-d", "refs/remotes/origin/main"},
	} {
		repo := filepath.Join(padOf(tmp), name)
		pushedRepo(t, repo, "a.go")
		gitIn(t, repo, change...)
		if got := listed(s, "scratchpad/"+name); got != "a.go" {
			t.Errorf("%s: listed %q", name, got)
		}
	}
}

func TestScanLeavesOutWhatIsMadeAgain(t *testing.T) {
	s, tmp, _, cfg := symlinkScan(t)
	pad := padOf(tmp)
	write(t, filepath.Join(pad, "out", cacheTag), cacheSignature+"\n# a cache")
	write(t, filepath.Join(pad, "out", "debug", "app"), "built")
	write(t, filepath.Join(pad, "fake", cacheTag), "no signature")
	write(t, filepath.Join(pad, "fake", "mine"), "mine")
	write(t, filepath.Join(pad, "rs", "target", cargoInfo), "{}")
	write(t, filepath.Join(pad, "rs", "target", "debug", "app"), "built")
	write(t, filepath.Join(pad, "target", "mine"), "mine")
	write(t, filepath.Join(pad, "mixed", cargoInfo), "{}")
	write(t, filepath.Join(pad, "mixed", "mine"), "mine")
	write(t, filepath.Join(pad, "venv", "lib", "site-packages", "x.py"), "theirs")
	write(t, filepath.Join(pad, "__pycache__", "x.pyc"), "built")
	want := "fake/CACHEDIR.TAG fake/mine mixed/.rustc_info.json mixed/mine target/mine"
	if got := listed(s, "scratchpad"); got != want {
		t.Fatalf("listed %q, want %q", got, want)
	}
	// A build into the scratchpad itself does not hide the session's files.
	write(t, filepath.Join(pad, cacheTag), cacheSignature)
	if got := listed(s, "scratchpad"); got != cacheTag+" "+want {
		t.Fatalf("listed %q with a tag at the top", got)
	}
	// What a person uploaded stays, but for node_modules.
	up := filepath.Join(cfg, "uploads", sessionLive)
	write(t, filepath.Join(up, "c", cacheTag), cacheSignature)
	write(t, filepath.Join(up, "c", "site-packages", "x.py"), "given")
	write(t, filepath.Join(up, "c", "node_modules", "x.js"), "theirs")
	if got := listed(s, "uploads"); got != "c/CACHEDIR.TAG c/site-packages/x.py" {
		t.Fatalf("listed uploads %q", got)
	}
}
