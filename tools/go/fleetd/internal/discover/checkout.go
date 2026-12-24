package discover

import (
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
	"slices"
	"strings"
	"time"
)

// What a walk of a session's scratchpad and task outputs leaves out because it can be had again
// (#11595): installed packages, build output and caches (madeAgain), and the files of a git checkout
// that a remote has as they are (checkout).

const (
	// cacheTag marks a dir as a cache that its tool can make again (https://bford.info/cachedir/):
	// cargo, uv, pytest, mypy and ruff write it. cacheSignature is how a valid one starts.
	cacheTag       = "CACHEDIR.TAG"
	cacheSignature = "Signature: 8a477f597d28d172789f06886806bc55"
	// cargoInfo is in every cargo target dir, also in one with no cacheTag: cargo writes that only in
	// a dir it made itself.
	cargoInfo = ".rustc_info.json"
	// checkoutFor is how long a checkout's list is good while its HEAD and index do not change: a
	// push or a fetch changes neither. checkoutRetry is that when git failed.
	checkoutFor   = time.Hour
	checkoutRetry = 10 * time.Minute
)

// packageDirs hold what a package manager or an interpreter wrote, at any depth. In a session's own
// uploads only packagesDir is left out: the rest of those is what a person gave it.
var packageDirs = []string{packagesDir, "site-packages", "__pycache__"}

// madeAgain is whether dir, which holds entries, is a cache or build output.
func madeAgain(dir string, entries []os.DirEntry) bool {
	for _, e := range entries {
		switch e.Name() {
		case cargoInfo:
			if e.Type().IsRegular() && filepath.Base(dir) == "target" {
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

// hasAll is whether each regular file under dir, at rel, is on a remote as it is.
func (c *checkout) hasAll(dir, rel string) bool {
	return filepath.WalkDir(dir, func(path string, e fs.DirEntry, err error) error {
		if err != nil {
			return err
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
	c := &checkout{key: key, used: now, until: now.Add(checkoutFor)}
	var old map[string]pushedFile
	if was != nil {
		old = was.pushed
	}
	var ok bool
	if c.pushed, ok = pushedFiles(ctx, dir, s.o.GitTimeout, old); !ok {
		c.until = now.Add(checkoutRetry)
	}
	if ctx.Err() == nil {
		s.checkouts[dir] = c
	}
	return c
}

// checkoutKey is the stamps of a checkout's HEAD and index. A worktree's .git is a file that names
// the dir that holds them.
func checkoutKey(dir string) [2]fileStamp {
	git := filepath.Join(dir, ".git")
	if b, err := os.ReadFile(git); err == nil {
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
// reads the working files, so none of the repo's filters or hooks runs, and git may not fetch. ok is
// false when a git command failed.
func pushedFiles(ctx context.Context, dir string, timeout time.Duration, old map[string]pushedFile) (map[string]pushedFile, bool) {
	git := func(args ...string) (string, bool) {
		return git(ctx, dir, timeout, append([]string{"-c", "protocol.allow=never"}, args...)...)
	}
	urls, ok := git("config", "--get-regexp", `^remote\..*\.url$`)
	if !ok {
		return nil, true // git config fails when there is no remote
	}
	for _, line := range strings.Split(urls, "\n") {
		_, url, _ := strings.Cut(line, " ")
		if CleanRemote(url) == "" {
			return nil, true // a remote on this machine: what it has may be nowhere else
		}
	}
	// HEAD's commits that no remote has, and as "-<commit>" the ones a remote has that they start from.
	out, ok := git("rev-list", "--boundary", "HEAD", "--not", "--remotes")
	if !ok {
		return nil, false
	}
	base := "HEAD"
	if out != "" {
		lines := strings.Split(out, "\n")
		i := slices.IndexFunc(lines, func(l string) bool { return strings.HasPrefix(l, "-") })
		if i < 0 {
			return nil, true
		}
		base = lines[i][1:]
	}
	tree, ok := git("ls-tree", "-r", "-z", "--full-tree", base)
	if !ok {
		return nil, false
	}
	pushed := map[string]pushedFile{}
	for _, entry := range strings.Split(tree, "\x00") {
		meta, rel, _ := strings.Cut(entry, "\t")
		f := strings.Fields(meta) // mode, type, name
		if len(f) != 3 || !strings.HasPrefix(f[0], "100") || !filepath.IsLocal(rel) {
			continue // a symlink or a submodule
		}
		if ctx.Err() != nil {
			return pushed, false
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
		if at, ok := sameBlob(path, f[2]); ok {
			pushed[rel] = pushedFile{at: at, blob: f[2]}
		}
	}
	return pushed, true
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
