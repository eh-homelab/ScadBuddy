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

	"golang.org/x/sys/unix"
)

// gitIn runs git in dir with none of this machine's config. A commit starts no
// maintenance, which goes on in the background and removes its lock file while the test
// reads the repo.
func gitIn(t *testing.T, dir string, args ...string) {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("no git")
	}
	cmd := exec.Command("git", append([]string{"-C", dir, "-c", "maintenance.auto=false"}, args...)...)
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
	settle(t, dir)
}

// settle makes the files under dir old enough for their stamps to count.
func settle(t *testing.T, dir string) {
	t.Helper()
	at := time.Now().Add(-time.Minute)
	if err := filepath.WalkDir(dir, func(path string, e os.DirEntry, err error) error {
		if err != nil || !e.Type().IsRegular() {
			return err
		}
		return os.Chtimes(path, at, at)
	}); err != nil {
		t.Fatal(err)
	}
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
	// Nor does a deep dir of packages in a checkout count.
	write(t, filepath.Join(repo, "1/2/3/4/5/6/7/8/9/node_modules/x.js"), "theirs")
	listed(s, "scratchpad/r")
	if n := s.unsendable[sessionLive]; n != 0 {
		t.Fatalf("%d unsendable with deep packages", n)
	}
	// A change with no git command is seen at the next scan.
	write(t, filepath.Join(repo, "same.go"), "changed")
	if got := listed(s, "scratchpad/r"); got != want[:len(want)-len("staged.go")]+"same.go staged.go" {
		t.Fatalf("listed %q after a change", got)
	}
	// A push changes neither HEAD nor the index.
	gitIn(t, repo, "add", "-A")
	gitIn(t, repo, "commit", "-q", "-m", "all")
	settle(t, repo)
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
	settle(t, tree)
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

// A .git that would block a read, or never end one, makes no checkout.
func TestScanReadsNoOddGitFile(t *testing.T) {
	s, tmp, _, _ := symlinkScan(t)
	pad := padOf(tmp)
	write(t, filepath.Join(pad, "fifo", "mine"), "mine")
	if err := unix.Mkfifo(filepath.Join(pad, "fifo", ".git"), 0o600); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(pad, "link", "mine"), "mine")
	symlink(t, "/dev/zero", filepath.Join(pad, "link", ".git"))
	if got := listed(s, "scratchpad"); got != "fifo/mine link/mine" {
		t.Fatalf("listed %q", got)
	}
	if len(s.checkouts) != 0 {
		t.Fatalf("checkouts %v", s.checkouts)
	}
}

// A file changed a moment ago can change again with the same stamp, so it is listed until it settled.
func TestScanListsAFileThatJustChanged(t *testing.T) {
	s, tmp, _, _ := symlinkScan(t)
	repo := filepath.Join(padOf(tmp), "r")
	pushedRepo(t, repo, "a.go", "b.go")
	write(t, filepath.Join(repo, "b.go"), "pushed b.go")
	if got := listed(s, "scratchpad/r"); got != "b.go" {
		t.Fatalf("listed %q", got)
	}
	settle(t, repo)
	ahead := time.Now().Add(24 * time.Hour)
	if err := os.Chtimes(filepath.Join(repo, "a.go"), ahead, ahead); err != nil {
		t.Fatal(err)
	}
	s.now = func() time.Time { return time.Now().Add(2 * settled) }
	if got := listed(s, "scratchpad/r"); got != "" {
		t.Fatalf("listed %q once settled", got)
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
	write(t, filepath.Join(pad, "zig-0.17.1", zigBinary), "binary")
	write(t, filepath.Join(pad, "zig-0.17.1", zigStd), "std")
	write(t, filepath.Join(pad, "zig-src", zigStd), "std")
	write(t, filepath.Join(pad, "own", zigBinary), "mine")
	want := "fake/CACHEDIR.TAG fake/mine mixed/.rustc_info.json mixed/mine own/zig target/mine zig-src/lib/std/std.zig"
	if got := listed(s, "scratchpad"); got != want {
		t.Fatalf("listed %q, want %q", got, want)
	}
	// Nor does a cache below the deepest dir of the walk count as a file core cannot take.
	deep := filepath.Join(pad, "1/2/3/4/5/6/7/8")
	write(t, filepath.Join(deep, "out", cacheTag), cacheSignature)
	listed(s, "scratchpad")
	if n := s.unsendable[sessionLive]; n != 0 {
		t.Fatalf("%d unsendable with a deep cache", n)
	}
	write(t, filepath.Join(deep, "mine", "x"), "mine")
	listed(s, "scratchpad")
	if n := s.unsendable[sessionLive]; n != 1 {
		t.Fatalf("%d unsendable with a deep dir of the session's own, want 1", n)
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

func TestScanLeavesOutAGoVendorDirOutsideACheckout(t *testing.T) {
	s, tmp, _, _ := symlinkScan(t)
	pad := padOf(tmp)
	const list = "## workspace\n# example.com/a v1.2.3\n## explicit; go 1.23\nexample.com/a/pkg\n"
	vendor := func(dir string) {
		write(t, filepath.Join(dir, goModules), list)
		write(t, filepath.Join(dir, "example.com", "a", "pkg", "a.go"), "package pkg")
	}
	vendor(filepath.Join(pad, "check"))
	vendor(filepath.Join(pad, "copy", "vendor"))
	write(t, filepath.Join(pad, "copy", "main.go"), "package main")
	// A modules.txt that names no package here is a file of the session's own.
	write(t, filepath.Join(pad, "notes", goModules), list)
	write(t, filepath.Join(pad, "plain", goModules), "example.com/a/pkg\n")
	write(t, filepath.Join(pad, "plain", "example.com", "a", "pkg", "a.go"), "mine")
	want := "copy/main.go notes/modules.txt plain/example.com/a/pkg/a.go plain/modules.txt"
	if got := listed(s, "scratchpad"); got != want {
		t.Fatalf("listed %q, want %q", got, want)
	}
	// Nor does one below the deepest dir of the walk count as a file core cannot take.
	vendor(filepath.Join(pad, "1/2/3/4/5/6/7/8", "check"))
	listed(s, "scratchpad")
	if n := s.unsendable[sessionLive]; n != 0 {
		t.Fatalf("%d unsendable with a deep vendor dir", n)
	}
	// One in the scratchpad itself does not hide the session's files.
	vendor(pad)
	if got := listed(s, "scratchpad"); !strings.Contains(got, "copy/main.go") {
		t.Fatalf("listed %q with a vendor dir at the top", got)
	}
}

func TestScanKeepsAChangedVendoredFileOfACheckout(t *testing.T) {
	s, tmp, _, _ := symlinkScan(t)
	repo := filepath.Join(padOf(tmp), "repo")
	write(t, filepath.Join(repo, "vendor", goModules), "# example.com/a v1.2.3\n## explicit\nexample.com/a\n")
	write(t, filepath.Join(repo, "vendor", "example.com", "a", "b.go"), "package a")
	pushedRepo(t, repo, "vendor/example.com/a/a.go")
	write(t, filepath.Join(repo, "vendor", "example.com", "a", "a.go"), "package a // patched")
	settle(t, repo)
	got := listed(s, "scratchpad")
	if !strings.Contains(got, "vendor/example.com/a/a.go") || strings.Contains(got, "b.go") {
		t.Fatalf("listed %q, want the patched file and not the other", got)
	}
}
