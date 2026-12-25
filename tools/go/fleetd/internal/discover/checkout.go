package discover

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha1" //nolint:gosec // git names its blobs by SHA-1
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"hash"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
)

// What a walk of a session's scratchpad and task outputs leaves out because it can be had again
// (#11595): installed packages, build output, caches and Zig releases (madeAgain), Go vendor dirs outside a git
// checkout (isGoVendor), and the files of a git checkout that a remote has as they are (checkout).

const (
	// cacheTag marks a dir as a cache that its tool can make again (https://bford.info/cachedir/):
	// cargo, uv, pytest, mypy and ruff write it. cacheSignature is how a valid one starts.
	cacheTag       = "CACHEDIR.TAG"
	cacheSignature = "Signature: 8a477f597d28d172789f06886806bc55"
	// cargoInfo is in every cargo target dir, also in one with no cacheTag: cargo writes that only in
	// a dir it made itself.
	cargoInfo = ".rustc_info.json"
	// zigBinary beside zigStd is an unpacked Zig release, thousands of files. Zig's own repo has no
	// binary there.
	zigBinary = "zig"
	zigStd    = "lib/std/std.zig"
	// checkoutFor is how long a checkout's list is good while its HEAD and index do not change: a
	// push or a fetch changes neither. checkoutRetry is that when git failed.
	checkoutFor   = time.Hour
	checkoutRetry = 10 * time.Minute
	// settled is how old a file's last change must be for its stamp to say that it did not change
	// since: a write in the same tick of the file system's clock leaves the stamp as it is.
	settled = time.Second
	// goModules is the list of packages in a Go vendor dir, and goModulesMax how much of it is read to
	// find the first one.
	goModules    = "modules.txt"
	goModulesMax = 64 << 10
	// gitFileMax is more than a worktree's .git file holds.
	gitFileMax = 8 << 10
)

// packageDirs hold what a package manager or an interpreter wrote, at any depth. In a session's own
// uploads only packagesDir is left out: the rest of those is what a person gave it.
var packageDirs = []string{packagesDir, "site-packages", "__pycache__"}

// madeAgain is whether dir, which holds entries, is a cache, build output or an unpacked Zig release.
func madeAgain(dir string, entries []os.DirEntry) bool {
	for _, e := range entries {
		switch e.Name() {
		case cargoInfo:
			if e.Type().IsRegular() && filepath.Base(dir) == "target" {
				return true
			}
		case zigBinary:
			if st, err := os.Lstat(filepath.Join(dir, zigStd)); err == nil && st.Mode().IsRegular() && e.Type().IsRegular() {
				return true
			}
		case cacheTag:
			f, err := Open(File{Abs: filepath.Join(dir, cacheTag)})
			if err != nil {
				continue
			}
			head := make([]byte, len(cacheSignature))
			_, err = io.ReadFull(f, head)
			_ = f.Close()
			if err == nil && string(head) == cacheSignature {
				return true
			}
		}
	}
	return false
}

// goModule is the line in modules.txt that starts a module's list of packages.
var goModule = regexp.MustCompile(`^# \S+ v\d`)

// isGoVendor is whether dir, which holds entries, is what "go mod vendor" or "go work vendor" wrote:
// its modules.txt names modules, and the first package it names is a dir here.
func isGoVendor(dir string, entries []os.DirEntry) bool {
	if !slices.ContainsFunc(entries, func(e os.DirEntry) bool { return e.Name() == goModules && e.Type().IsRegular() }) {
		return false
	}
	f, err := Open(File{Abs: filepath.Join(dir, goModules)})
	if err != nil {
		return false
	}
	defer f.Close()
	module := false
	for lines := bufio.NewScanner(io.LimitReader(f, goModulesMax)); lines.Scan(); {
		line := lines.Text()
		if strings.HasPrefix(line, "#") {
			module = module || goModule.MatchString(line)
			continue
		}
		return module && filepath.IsLocal(line) && isDir(filepath.Join(dir, line))
	}
	return false
}

// isMadeAgain is madeAgain of a dir that is not read yet, or, in no checkout, isGoVendor.
func isMadeAgain(dir string, inCheckout bool) bool {
	entries, err := os.ReadDir(dir)
	return err == nil && (madeAgain(dir, entries) || !inCheckout && isGoVendor(dir, entries))
}

// fileStamp says a file did not change.
type fileStamp struct {
	size, ino int64
	mtime     time.Time
}

func stampOf(st os.FileInfo) fileStamp { return fileStamp{st.Size(), inode(st), st.ModTime()} }

type pushedFile struct {
	at   fileStamp
	blob string
}

// checkout is the files of a git checkout, by path in it, whose content is the content that path
// has in a commit a remote has. A file that is changed, staged, new, ignored, or committed and not
// pushed is not one of them.
type checkout struct {
	key    [2]fileStamp // its HEAD and index
	until  time.Time
	used   time.Time
	pushed map[string]pushedFile
}

// has is whether the file at rel, now st, is on a remote as it is.
func (c *checkout) has(rel string, st os.FileInfo) bool {
	p, ok := c.pushed[rel]
	return ok && p.at == stampOf(st)
}

// hasAll is whether each regular file under dir, at rel, is on a remote as it is, or can be made again.
func (c *checkout) hasAll(dir, rel string) bool {
	return filepath.WalkDir(dir, func(path string, e fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if e.IsDir() {
			if slices.Contains(packageDirs, e.Name()) || isMadeAgain(path, true) {
				return fs.SkipDir
			}
			return nil
		}
		if !e.Type().IsRegular() {
			return nil
		}
		st, err := e.Info()
		if err != nil {
			return err
		}
		if !c.has(rel+strings.TrimPrefix(path, dir), st) {
			return fs.ErrExist
		}
		return nil
	}) == nil
}

// checkoutAt is the checkout whose top is dir, read again when its HEAD or index changed.
func (s *Scanner) checkoutAt(ctx context.Context, dir string) *checkout {
	now := s.now()
	key := checkoutKey(dir)
	was := s.checkouts[dir]
	if was != nil && was.key == key && now.Before(was.until) {
		was.used = now
		return was
	}
	c := &checkout{key: key, used: now}
	var old map[string]pushedFile
	if was != nil {
		old = was.pushed
	}
	var good time.Duration
	c.pushed, good = pushedFiles(ctx, dir, s.o.GitTimeout, old)
	c.until = now.Add(good)
	if ctx.Err() == nil {
		s.checkouts[dir] = c
	}
	return c
}

// isCheckout is whether a dir with these entries is the top of a checkout: its .git is a dir or a
// file, and not a symlink or a FIFO.
func isCheckout(entries []os.DirEntry) bool {
	return slices.ContainsFunc(entries, func(e os.DirEntry) bool {
		return e.Name() == ".git" && (e.IsDir() || e.Type().IsRegular())
	})
}

// checkoutKey is the stamps of a checkout's HEAD and index. A worktree's .git is a file that names
// the dir that holds them.
func checkoutKey(dir string) [2]fileStamp {
	git := filepath.Join(dir, ".git")
	if f, err := Open(File{Abs: git}); err == nil {
		b, _ := io.ReadAll(io.LimitReader(f, gitFileMax))
		_ = f.Close()
		to, _ := strings.CutPrefix(strings.TrimSpace(string(b)), "gitdir: ")
		if git = to; !filepath.IsAbs(to) {
			git = filepath.Join(dir, to)
		}
	}
	var key [2]fileStamp
	for i, name := range []string{"HEAD", "index"} {
		if st, err := os.Stat(filepath.Join(git, name)); err == nil {
			key[i] = stampOf(st)
		}
	}
	return key
}

// pushedFiles reads a checkout's files (checkout.pushed). It compares each file with git's name for
// the content, and reads again only a file that is not in old as it is. It runs no git command that
// reads the working files, so none of the repo's filters or hooks runs, and git may not fetch. It also
// answers how long that is good.
func pushedFiles(ctx context.Context, dir string, timeout time.Duration, old map[string]pushedFile) (map[string]pushedFile, time.Duration) {
	git := func(args ...string) (string, bool) {
		return git(ctx, dir, timeout, append([]string{"-c", "protocol.allow=never"}, args...)...)
	}
	urls, ok := git("config", "--get-regexp", `^remote\..*\.url$`)
	if !ok {
		return nil, checkoutFor // git config fails when there is no remote
	}
	for _, line := range strings.Split(urls, "\n") {
		_, url, _ := strings.Cut(line, " ")
		if CleanRemote(url) == "" {
			return nil, checkoutFor // a remote on this machine: what it has may be nowhere else
		}
	}
	// HEAD's commits that no remote has, and as "-<commit>" the ones a remote has that they start from.
	out, ok := git("rev-list", "--boundary", "HEAD", "--not", "--remotes")
	if !ok {
		return nil, checkoutRetry
	}
	base := "HEAD"
	if out != "" {
		lines := strings.Split(out, "\n")
		i := slices.IndexFunc(lines, func(l string) bool { return strings.HasPrefix(l, "-") })
		if i < 0 {
			return nil, checkoutFor
		}
		base = lines[i][1:]
	}
	tree, ok := git("ls-tree", "-r", "-z", "--full-tree", base)
	if !ok {
		return nil, checkoutRetry
	}
	pushed, good := map[string]pushedFile{}, checkoutFor
	for _, entry := range strings.Split(tree, "\x00") {
		meta, rel, _ := strings.Cut(entry, "\t")
		f := strings.Fields(meta) // mode, type, name
		if len(f) != 3 || !strings.HasPrefix(f[0], "100") || !filepath.IsLocal(rel) {
			continue // a symlink or a submodule
		}
		if ctx.Err() != nil {
			return pushed, 0
		}
		path := filepath.Join(dir, rel)
		st, err := os.Lstat(path)
		if err != nil || !st.Mode().IsRegular() {
			continue
		}
		if was, ok := old[rel]; ok && was.blob == f[2] && was.at == stampOf(st) {
			pushed[rel] = was
			continue
		}
		// A time to come is not a change of a moment ago: a write would set it to now.
		if since := time.Since(st.ModTime()); since >= 0 && since < settled {
			good = settled // read again at the next scan after that
			continue
		}
		if at, ok := sameBlob(path, f[2]); ok && at == stampOf(st) {
			pushed[rel] = pushedFile{at: at, blob: f[2]}
		}
	}
	return pushed, good
}

// sameBlob is whether the file's content is git's blob of that name, and the file's stamp then.
func sameBlob(path, blob string) (fileStamp, bool) {
	f, err := Open(File{Abs: path})
	if err != nil {
		return fileStamp{}, false
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return fileStamp{}, false
	}
	var h hash.Hash = sha1.New() //nolint:gosec // as above
	if len(blob) == hex.EncodedLen(sha256.Size) {
		h = sha256.New()
	}
	fmt.Fprintf(h, "blob %d\x00", st.Size())
	if n, err := io.Copy(h, f); err != nil || n != st.Size() {
		return fileStamp{}, false
	}
	want, err := hex.DecodeString(blob)
	return stampOf(st), err == nil && bytes.Equal(h.Sum(nil), want)
}
