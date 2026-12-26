package discover

// Every session on the machine and every file of each (#8612): the sessions whose process has
// ended are found by their transcripts under <config dir>/projects, and each session's files
// are its transcript, its subagents' transcripts, its pasted uploads, the pastes its prompts
// named, its scratchpad and task outputs under /tmp/claude-<uid>, and what beside.go lists.

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"maps"
	"mime"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

// File is one file of a session that fleetd uploads. Path is relative to the session, as core
// keeps it: `transcript.jsonl`, `subagents/agent-<id>.jsonl`, `uploads/…`, `paste-cache/…`,
// `scratchpad/…`, `tasks/…`, or a name of beside.go.
type File struct {
	SessionID  string
	Path       string
	Abs        string
	Root       string
	Transcript bool
	Live       bool
	MediaType  string
	Size       int64
	ModTime    time.Time
	Ino        uint64
	// Sessions is set for a paste only: each session with a row that used it, in the
	// history's order. SessionID is the first of them; the uploader sends the paste under
	// the one core holds it under, if core holds it.
	Sessions []string
}

// Result is a scan: the registry's rows and the files of their sessions.
type Result struct {
	Rows  []Row
	Files []File
	// FullAt is when the last full scan began: Files has each file an ended session had then.
	FullAt time.Time
	// Unsendable is, by session, how many of its files are not in Files because core takes
	// none like them, or has another file at their path (skip logs each).
	Unsendable map[string]int
}

const (
	// DefaultFileMax is the largest session file fleetd uploads (core's blobstore.FileMax);
	// a larger one is skipped and logged once.
	DefaultFileMax = 32 << 20
	// headMax is how much of a transcript's start is read for an ended session's cwd.
	headMax = 256 << 10
	// tailMax is how much of a transcript's end is read for a continued-in entry.
	tailMax = 64 << 10
	// pathBytes is the longest path core keeps a file under.
	pathBytes = 1024
	// walkDepth bounds a scratchpad's, task dir's or upload dir's depth.
	walkDepth = 8
	// packagesDir is the dir npm installs a project's packages in: a walk leaves it out at any
	// depth, since the packages can be installed again and are not the session's.
	packagesDir = "node_modules"
	// DefaultFullEvery is how often a scan reads every session under projects/, not only
	// the live ones (about a second on a machine of some thousands of sessions, measured
	// 2026-11-28).
	DefaultFullEvery = time.Minute
)

var (
	agentFile = regexp.MustCompile(`^agent-[A-Za-z0-9_-]{1,200}\.jsonl$`)
	// segment is a name core keeps in a file's path (tools/go/core/internal/fleet/files.go).
	segment   = regexp.MustCompile(`^[A-Za-z0-9._@+=,-][A-Za-z0-9._@+=, -]{0,254}$`)
	pasteHash = regexp.MustCompile(`^[0-9a-f]{16}$`)
	// mediaPattern is a media type core keeps: no parameters.
	mediaPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$`)
)

// head is what a transcript's start says of its session, and its end's continued-in, kept
// per file so a scan reads a transcript again only when it changed.
type head struct {
	ino, size   int64
	cwd         string
	version     string
	branch      string
	continuedIn string
	// slug is the name of the session's plan files, by the last entry read that has one.
	slug string
	// tail is where the next read of the end starts: just past the last line end read, so a
	// growing transcript's end is read once.
	tail int64
}

// history is the sessions of each paste in a config dir's history.jsonl, read as it grows.
type history struct {
	size   int64
	pastes map[string][]string // paste hash → the sessions that used it, in the history's order
}

// place is where a session's files are: its config dir, its transcript and its dirs under
// TmpRoot.
type place struct {
	dir, transcript string
	tmp             []string
}

// Scanner scans and keeps what it read of each transcript. A full scan, of every session
// under projects/, runs at most every Options.FullEvery; the scans between read the live
// sessions and their files only, and keep the ended sessions of the last full scan; a session
// that ended since the last scan is read once more (justEnded). It is safe for one goroutine.
type Scanner struct {
	o        Options
	mu       sync.Mutex
	heads    map[string]head
	hist     map[string]*history
	skipped  map[string]bool
	now      func() time.Time
	lastFull time.Time
	places   map[string]place
	// newest is, by project dir, the session whose transcript changed last at the last full scan: the
	// project's memory goes with it (beside.go).
	newest map[string]string
	// listed is what names read of each dir in this scan.
	listed map[string][]string
	// logs is what childLogs read of each dir in this scan.
	logs map[string]map[string][]string
	// The last full scan's sessions, as Scan returns them: endedRows by session id,
	// endedFiles by session id and path. A scan copies them; nothing changes them.
	endedRows  []Row
	endedFiles []File
	// unsendable is Result.Unsendable without the pastes; fullNext asks for a full scan (FullNext).
	unsendable map[string]int
	fullNext   atomic.Bool
	// live is where the files are of each session that was live at the last scan.
	live map[string]place
	// checkouts are the git checkouts of the last scans, by dir (checkout.go).
	checkouts map[string]*checkout
}

// NewScanner is a Scanner of o.
func NewScanner(o Options) *Scanner {
	if o.FileMax <= 0 {
		o.FileMax = DefaultFileMax
	}
	if o.FullEvery <= 0 {
		o.FullEvery = DefaultFullEvery
	}
	return &Scanner{o: o, heads: map[string]head{}, hist: map[string]*history{}, skipped: map[string]bool{},
		now: time.Now, places: map[string]place{}, unsendable: map[string]int{}, checkouts: map[string]*checkout{}}
}

// FullNext makes the next Scan a full one. It is safe beside a running Scan.
func (s *Scanner) FullNext() { s.fullNext.Store(true) }

// DefaultTmpRoot is Claude Code's per-user temporary dir, /tmp/claude-<uid>: each session's
// scratchpad and task outputs are under <project slug>/<session id>/ there.
func DefaultTmpRoot() string { return filepath.Join(os.TempDir(), "claude-"+strconv.Itoa(os.Getuid())) }

func inode(st os.FileInfo) int64 {
	if s, ok := st.Sys().(*syscall.Stat_t); ok {
		return int64(s.Ino)
	}
	return 0
}

// skip logs once that a file is not uploaded, and why.
func (s *Scanner) skip(path, why string) {
	if !s.skipped[path] {
		s.skipped[path] = true
		slog.Info("fleetd: a session file is not uploaded", "why", why, "path", path)
	}
}

// Scan reads every config dir's sessions, live and ended, and their files.
func (s *Scanner) Scan(ctx context.Context) Result {
	s.mu.Lock()
	defer s.mu.Unlock()
	live := Scan(ctx, s.o)
	now := s.now()
	s.listed, s.logs = map[string][]string{}, map[string]map[string][]string{}
	if s.fullNext.Swap(false) || s.lastFull.IsZero() || now.Sub(s.lastFull) >= s.o.FullEvery {
		s.full(ctx, now)
		s.lastFull = now
	} else {
		s.justEnded(ctx, live)
	}
	s.live = make(map[string]place, len(live))
	liveIDs := make(map[string]bool, len(live))
	var liveRows []Row
	var files []File
	// A live session's scratchpad may be new since the full scan: the tmp root is read once a
	// scan for the live sessions that have no tmp dir.
	noTmp := map[string]bool{}
	for _, r := range live {
		if p, ok := s.places[r.SessionID]; !ok || p.transcript == "" || len(p.tmp) == 0 {
			noTmp[r.SessionID] = true
		}
	}
	var tmps map[string][]string
	if len(noTmp) > 0 {
		tmps = s.tmpDirs(func(id string) bool { return noTmp[id] })
	}
	for _, r := range live {
		if liveIDs[r.SessionID] {
			continue
		}
		r.Live = true
		p, ok := s.places[r.SessionID]
		if !ok || p.transcript == "" {
			p = place{dir: r.ConfigDir, transcript: r.TranscriptPath}
		}
		if len(p.tmp) == 0 {
			p.tmp = tmps[r.SessionID]
		}
		if p.transcript != "" {
			if st, err := os.Lstat(p.transcript); err == nil && st.Mode().IsRegular() {
				if h := s.head(p.transcript, st); h.continuedIn != "" && h.continuedIn != r.SessionID {
					r.ContinuedIn = h.continuedIn
				}
			}
		}
		liveIDs[r.SessionID] = true
		s.live[r.SessionID] = p
		liveRows = append(liveRows, r)
		files = append(files, s.files(ctx, r.SessionID, true, p)...)
	}
	unsendable := maps.Clone(s.unsendable)
	for _, dir := range s.o.ConfigDirs {
		// A paste several sessions used is listed once, under the first of them that has a row,
		// with each of them that has a row in Sessions.
		for hash, ids := range s.pastes(dir) {
			var with []string
			for _, id := range ids {
				if _, ok := s.places[id]; ok || liveIDs[id] {
					with = append(with, id)
				}
			}
			if len(with) == 0 {
				continue
			}
			id := with[0]
			path := filepath.Join(dir, "paste-cache", hash+".txt")
			st, err := os.Lstat(path)
			if err != nil || !st.Mode().IsRegular() {
				continue
			}
			if st.Size() > s.o.FileMax {
				s.skip(path, "it is larger than the upload limit")
				for _, id := range with {
					unsendable[id]++
				}
				continue
			}
			files = append(files, File{SessionID: id, Path: "paste-cache/" + hash + ".txt", Abs: path, Live: liveIDs[id],
				MediaType: "text/plain", Size: st.Size(), ModTime: st.ModTime(), Ino: uint64(inode(st)), Sessions: with})
		}
	}
	// The live rows come sorted by session id from Scan, and the ended ones from full; the
	// files are the few live ones merged into the ended ones, each slice made at its size.
	out := Result{Rows: make([]Row, 0, len(liveRows)+len(s.endedRows)),
		Files: make([]File, 0, len(files)+len(s.endedFiles)), FullAt: s.lastFull, Unsendable: unsendable}
	out.Rows = append(out.Rows, liveRows...)
	for _, r := range s.endedRows {
		if !liveIDs[r.SessionID] {
			out.Rows = append(out.Rows, r)
		}
	}
	slices.SortStableFunc(files, byFile)
	i := 0
	for _, f := range s.endedFiles {
		if liveIDs[f.SessionID] {
			continue
		}
		for i < len(files) && byFile(files[i], f) <= 0 {
			out.Files = append(out.Files, files[i])
			i++
		}
		out.Files = append(out.Files, f)
	}
	out.Files = append(out.Files, files[i:]...)
	return out
}

// byFile orders files by session id, then path.
func byFile(a, b File) int {
	if c := strings.Compare(a.SessionID, b.SessionID); c != 0 {
		return c
	}
	return strings.Compare(a.Path, b.Path)
}

// isDir is whether path is a dir and not a symlink.
func isDir(path string) bool {
	st, err := os.Lstat(path)
	return err == nil && st.IsDir()
}

// tmpOK is whether TmpRoot may be read: a dir, not a symlink, owned by this uid and of mode
// 0700, so no other local user made it or can write in it. Otherwise it is logged once and
// no tmp file is scanned.
func (s *Scanner) tmpOK() bool {
	if s.o.TmpRoot == "" {
		return false
	}
	st, err := os.Lstat(s.o.TmpRoot)
	if err != nil {
		return false
	}
	sys, ok := st.Sys().(*syscall.Stat_t)
	switch {
	case !st.IsDir():
		s.skip(s.o.TmpRoot, "the tmp root is a symlink or not a dir")
	case !ok || int(sys.Uid) != os.Getuid():
		s.skip(s.o.TmpRoot, "the tmp root is not owned by this user")
	case st.Mode().Perm() != 0o700:
		s.skip(s.o.TmpRoot, "the tmp root's mode is not 0700")
	default:
		return true
	}
	return false
}

// tmpDirs is each wanted session's <slug>/<session> dirs under TmpRoot, by session id: one for each
// project it ran in. A slug or session dir that is a symlink is left out.
func (s *Scanner) tmpDirs(want func(id string) bool) map[string][]string {
	out := map[string][]string{}
	if !s.tmpOK() {
		return out
	}
	slugs, _ := os.ReadDir(s.o.TmpRoot)
	for _, slug := range slugs {
		dir := filepath.Join(s.o.TmpRoot, slug.Name())
		if !slug.IsDir() || !isDir(dir) {
			continue
		}
		sessions, _ := os.ReadDir(dir)
		for _, e := range sessions {
			id := strings.ToLower(e.Name())
			path := filepath.Join(dir, e.Name())
			if !want(id) || !e.IsDir() || !isDir(path) {
				continue
			}
			out[id] = append(out[id], path)
		}
	}
	return out
}

// endedRow is the row of an ended session, by its transcript's head.
func endedRow(id string, p place, h head) Row {
	r := Row{SessionID: id, ConfigDir: p.dir, TranscriptPath: absolute(p.transcript), Cwd: h.cwd,
		CCVersion: h.version, GitBranch: h.branch}
	if h.continuedIn != id {
		r.ContinuedIn = h.continuedIn
	}
	return r
}

// justEnded reads the sessions that were live at the last scan and are not in live again, as
// ended ones. The last full scan is from before their end: it
// has their files as they were then, and no row of a session that began after it.
func (s *Scanner) justEnded(ctx context.Context, live []Row) {
	was := s.live
	for _, r := range live {
		delete(was, r.SessionID)
	}
	rows, files := []Row{}, []File{}
	for id, p := range was {
		st, err := os.Lstat(p.transcript)
		if err != nil || !st.Mode().IsRegular() {
			delete(was, id) // no transcript: no ended session
			continue
		}
		s.places[id] = p
		rows = append(rows, endedRow(id, p, s.head(p.transcript, st)))
		files = append(files, s.files(ctx, id, false, p)...)
	}
	if len(rows) == 0 {
		return
	}
	for _, r := range s.endedRows {
		if _, ok := was[r.SessionID]; !ok {
			rows = append(rows, r)
		}
	}
	for _, f := range s.endedFiles {
		if _, ok := was[f.SessionID]; !ok {
			files = append(files, f)
		}
	}
	slices.SortFunc(rows, func(a, b Row) int { return strings.Compare(a.SessionID, b.SessionID) })
	slices.SortStableFunc(files, byFile)
	s.endedRows, s.endedFiles = rows, slices.Clip(files)
}

// full reads every session under projects/ and keeps the ended ones' rows and files. A
// session that is live now is kept too: when it ends before the next full scan, it has no
// row until then.
func (s *Scanner) full(ctx context.Context, now time.Time) {
	clear(s.unsendable)
	places := map[string]place{}
	ended := map[string]Row{}
	seenHeads := map[string]bool{}
	s.newest = map[string]string{}
	changed := map[string]time.Time{}
	for _, dir := range s.o.ConfigDirs {
		if absolute(dir) == "" {
			continue
		}
		transcripts, _ := filepath.Glob(filepath.Join(dir, "projects", "*", "*.jsonl"))
		for _, path := range transcripts {
			id := strings.TrimSuffix(filepath.Base(path), ".jsonl")
			if !uuidPattern.MatchString(id) {
				continue
			}
			id = strings.ToLower(id)
			if _, dup := places[id]; dup {
				continue
			}
			st, err := os.Lstat(path)
			if err != nil || !st.Mode().IsRegular() {
				continue
			}
			seenHeads[path] = true
			h := s.head(path, st)
			places[id] = place{dir: dir, transcript: path}
			ended[id] = endedRow(id, places[id], h)
			if project := filepath.Dir(path); s.newest[project] == "" || st.ModTime().After(changed[project]) {
				s.newest[project], changed[project] = id, st.ModTime()
			}
		}
	}
	for path := range s.heads {
		if !seenHeads[path] {
			delete(s.heads, path)
		}
	}
	for path := range s.skipped {
		if _, err := os.Lstat(path); err != nil {
			delete(s.skipped, path) // gone: logged again if it comes back
		}
	}
	for id, d := range s.tmpDirs(func(id string) bool { _, ok := places[id]; return ok }) {
		if p := places[id]; len(p.tmp) == 0 {
			p.tmp = d
			places[id] = p
		}
	}
	rows := make([]Row, 0, len(ended))
	for _, r := range ended {
		rows = append(rows, r)
	}
	slices.SortFunc(rows, func(a, b Row) int { return strings.Compare(a.SessionID, b.SessionID) })
	var files []File
	for _, r := range rows {
		files = append(files, s.files(ctx, r.SessionID, false, places[r.SessionID])...)
	}
	slices.SortStableFunc(files, byFile)
	s.places, s.endedRows, s.endedFiles = places, rows, slices.Clip(files)
	if ctx.Err() == nil {
		maps.DeleteFunc(s.checkouts, func(_ string, c *checkout) bool { return c.used.Before(now) })
	}
}

// files is a session's transcript, its subagents' transcripts, its uploads, its
// scratchpad, task outputs and pasted pictures, and what is kept beside them (beside).
func (s *Scanner) files(ctx context.Context, id string, live bool, p place) []File {
	delete(s.unsendable, id)
	var out []File
	if p.transcript != "" {
		if st, err := os.Lstat(p.transcript); err == nil && st.Mode().IsRegular() {
			out = append(out, File{SessionID: id, Path: "transcript.jsonl", Abs: p.transcript, Transcript: true,
				Live: live, MediaType: "application/x-ndjson", Size: st.Size(), ModTime: st.ModTime(), Ino: uint64(inode(st))})
		}
		subs, _ := filepath.Glob(filepath.Join(filepath.Dir(p.transcript), id, "subagents", "*.jsonl"))
		for _, path := range subs {
			name := filepath.Base(path)
			if !agentFile.MatchString(name) {
				continue
			}
			if st, err := os.Lstat(path); err == nil && st.Mode().IsRegular() {
				out = append(out, File{SessionID: id, Path: "subagents/" + name, Abs: path, Transcript: true,
					Live: live, MediaType: "application/x-ndjson", Size: st.Size(), ModTime: st.ModTime(), Ino: uint64(inode(st))})
			}
		}
	}
	if uploads := filepath.Join(p.dir, "uploads"); p.dir != "" && isDir(uploads) {
		out = append(out, s.walk(ctx, id, live, uploads, filepath.Join(uploads, id), "uploads")...)
	}
	out = append(out, s.beside(ctx, id, live, p)...)
	for _, tmp := range p.tmp {
		if !s.tmpOK() || !isDir(filepath.Dir(tmp)) || !isDir(tmp) {
			continue
		}
		for _, name := range []string{"scratchpad", "tasks", "images"} {
			out = append(out, s.walk(ctx, id, live, s.o.TmpRoot, filepath.Join(tmp, name), name)...)
		}
	}
	// Core has one file for a path, and two of the dirs may hold one of the same name. While both are there,
	// each of them goes by its project, so the order of the dirs changes neither path
	// (TestAFileNeverTakesThePathOfAnotherProjects). A file that still meets another one's path is skipped
	// and counted as unsendable.
	named := make(map[string]int, len(out))
	for _, f := range out {
		named[f.Path]++
	}
	had := make(map[string]bool, len(out))
	kept := out[:0]
	for _, f := range out {
		if named[f.Path] > 1 {
			if path := s.pathByProject(f); path != "" {
				f.Path = path
			}
		}
		if had[f.Path] {
			s.skip(f.Abs, "another file of the session has its path")
			s.unsendable[id]++
			continue
		}
		had[f.Path] = true
		kept = append(kept, f)
	}
	return kept
}

// pathByProject is the path of a file under TmpRoot with its project's slug in it,
// <kind>/<project slug>/<rest>, or "" when core takes no such path or f is not under TmpRoot.
func (s *Scanner) pathByProject(f File) string {
	rel, ok := strings.CutPrefix(f.Abs, filepath.Clean(s.o.TmpRoot)+"/")
	slug, _, _ := strings.Cut(rel, "/")
	kind, rest, _ := strings.Cut(f.Path, "/")
	path := kind + "/" + slug + "/" + rest
	if !ok || !segment.MatchString(slug) || strings.HasSuffix(slug, " ") || len(path) > pathBytes {
		return ""
	}
	return path
}

// walk is the regular files under root, as <prefix>/<relative path>: root must be a dir and not a
// symlink, no symlink under it is followed, nothing outside it is read but a git dir (checkoutKey),
// and a name core would refuse and a file past FileMax are skipped. What can be had again
// (checkout.go) is left out and not counted as unsendable: in a scratchpad or task dir the
// packageDirs, build output, caches, a Go vendor dir and a checkout's files that a remote has, in any other dir a
// packagesDir. base is the checked dir above root from which Open opens each file without following
// a symlink.
func (s *Scanner) walk(ctx context.Context, id string, live bool, base, root, prefix string) []File {
	var out []File
	if !isDir(root) {
		return nil
	}
	unsendable := func(path, why string) {
		s.skip(path, why)
		s.unsendable[id]++
	}
	leave := packageDirs
	given := prefix != "scratchpad" && prefix != "tasks"
	if given {
		leave = packageDirs[:1]
	}
	// repo is the checkout that dir is in, if any, and top is the rel of its top.
	var visit func(dir, rel string, depth int, repo *checkout, top string)
	visit = func(dir, rel string, depth int, repo *checkout, top string) {
		entries, err := os.ReadDir(dir)
		if err != nil {
			return
		}
		if !given {
			// Never the root: a build that writes there leaves the session's own files beside its output.
			if depth > 0 && madeAgain(dir, entries) {
				return
			}
			if isCheckout(entries) {
				repo, top = s.checkoutAt(ctx, dir), rel
			}
			// In a checkout git says which vendored files are as they were, so a changed one is kept.
			if depth > 0 && repo == nil && isGoVendor(dir, entries) {
				return
			}
		}
		for _, e := range entries {
			name := e.Name()
			path := filepath.Join(dir, name)
			in := strings.TrimPrefix(strings.TrimPrefix(rel, top)+"/"+name, "/")
			if repo != nil && e.Type().IsRegular() {
				if st, err := e.Info(); err == nil && repo.has(in, st) {
					continue
				}
			}
			if !segment.MatchString(name) || strings.HasSuffix(name, " ") || name == "." || name == ".." {
				unsendable(path, "its name has a character core does not keep")
				continue
			}
			st, err := os.Lstat(path)
			if err != nil {
				continue
			}
			switch {
			case st.Mode()&os.ModeSymlink != 0:
				continue
			case st.IsDir():
				if slices.Contains(leave, name) {
					continue
				}
				if depth < walkDepth {
					visit(path, rel+"/"+name, depth+1, repo, top)
				} else if (given || !isMadeAgain(path, repo != nil)) && (repo == nil || !repo.hasAll(path, in)) {
					unsendable(path, "its dir is too deep")
				}
			case st.Mode().IsRegular():
				if st.Size() > s.o.FileMax {
					unsendable(path, "it is larger than the upload limit")
					continue
				}
				if st.Size() == 0 {
					continue
				}
				p := prefix + rel + "/" + name
				if len(p) > pathBytes {
					unsendable(path, "its path is too long")
					continue
				}
				out = append(out, File{SessionID: id, Path: p, Abs: path, Root: base, Live: live, MediaType: mediaTypeOf(name),
					Size: st.Size(), ModTime: st.ModTime(), Ino: uint64(inode(st))})
			}
		}
	}
	visit(root, "", 0, nil, "")
	return out
}

// mediaTypeOf is a file's type by its extension, with no parameters.
func mediaTypeOf(name string) string {
	t := mime.TypeByExtension(strings.ToLower(filepath.Ext(name)))
	if i := strings.IndexByte(t, ';'); i >= 0 {
		t = t[:i]
	}
	t = strings.TrimSpace(strings.ToLower(t))
	if t == "" || !mediaPattern.MatchString(t) {
		return "application/octet-stream"
	}
	return t
}

// head is the transcript's facts, read again only when its inode or size changed.
func (s *Scanner) head(path string, st os.FileInfo) head {
	ino, size := inode(st), st.Size()
	if h, ok := s.heads[path]; ok && h.ino == ino && h.size == size {
		return h
	}
	h, ok := s.heads[path]
	if !ok || h.ino != ino {
		h = head{}
	}
	h.ino, h.size = ino, size
	f, err := os.Open(path)
	if err != nil {
		return h
	}
	defer f.Close()
	if h.cwd == "" {
		readHead(f, &h)
	}
	if size > 0 {
		start := max(size-tailMax, 0)
		if h.tail <= size {
			start = max(start, h.tail)
		}
		if b, err := readAt(f, start, size-start); err == nil {
			if c := continuedIn(b); c != "" {
				h.continuedIn = c
			}
			if c := lastSlug(b); c != "" {
				h.slug = c
			}
			if i := bytes.LastIndexByte(b, '\n'); i >= 0 {
				h.tail = start + int64(i) + 1
			}
		}
	}
	s.heads[path] = h
	return h
}

func readAt(f *os.File, off, n int64) ([]byte, error) {
	b := make([]byte, n)
	got, err := f.ReadAt(b, off)
	if err != nil && err != io.EOF {
		return nil, err
	}
	return b[:got], nil
}

// readHead takes the first cwd, version and gitBranch the transcript's start names.
func readHead(f *os.File, h *head) {
	sc := bufio.NewScanner(io.NewSectionReader(f, 0, headMax))
	sc.Buffer(make([]byte, 64<<10), headMax)
	for sc.Scan() {
		line := sc.Bytes()
		if !bytes.Contains(line, []byte(`"cwd"`)) {
			continue
		}
		var e struct {
			Cwd       string `json:"cwd"`
			Version   string `json:"version"`
			GitBranch string `json:"gitBranch"`
		}
		if json.Unmarshal(line, &e) != nil || e.Cwd == "" {
			continue
		}
		h.cwd = absolute(e.Cwd)
		h.version = match(versionPattern, e.Version)
		h.branch = plain(e.GitBranch, 255)
		return
	}
}

// continuedIn is the last continued-in entry's session in b, or "".
func continuedIn(b []byte) string {
	var last string
	for _, line := range bytes.Split(b, []byte("\n")) {
		if !bytes.Contains(line, []byte(`"continued-in"`)) {
			continue
		}
		var e struct {
			Type string `json:"type"`
			Next string `json:"continuedInSessionId"`
		}
		if json.Unmarshal(line, &e) == nil && e.Type == "continued-in" && uuidPattern.MatchString(e.Next) {
			last = strings.ToLower(e.Next)
		}
	}
	return last
}

// pastes is the sessions of each paste the config dir's history.jsonl names, in the order the
// history names them: its prompts' pastedContents[].contentHash, the name of
// paste-cache/<hash>.txt. The file is read as it grows, and again whole when it shrank.
func (s *Scanner) pastes(dir string) map[string][]string {
	path := filepath.Join(dir, "history.jsonl")
	h := s.hist[dir]
	st, err := os.Lstat(path)
	if err != nil || !st.Mode().IsRegular() {
		delete(s.hist, dir)
		return nil
	}
	if h == nil || st.Size() < h.size {
		h = &history{pastes: map[string][]string{}}
		s.hist[dir] = h
	}
	if st.Size() == h.size {
		return h.pastes
	}
	f, err := os.Open(path)
	if err != nil {
		return h.pastes
	}
	defer f.Close()
	r := bufio.NewReader(io.NewSectionReader(f, h.size, st.Size()-h.size))
	read := h.size
	for {
		line, err := r.ReadBytes('\n')
		if err != nil {
			break // a line not ended yet is read at the next scan
		}
		read += int64(len(line))
		if !bytes.Contains(line, []byte(`"contentHash"`)) {
			continue
		}
		var e struct {
			SessionID string `json:"sessionId"`
			Pasted    map[string]struct {
				Hash string `json:"contentHash"`
			} `json:"pastedContents"`
		}
		if json.Unmarshal(line, &e) != nil || !uuidPattern.MatchString(e.SessionID) {
			continue
		}
		for _, p := range e.Pasted {
			if pasteHash.MatchString(p.Hash) {
				id := strings.ToLower(e.SessionID)
				if !slices.Contains(h.pastes[p.Hash], id) {
					h.pastes[p.Hash] = append(h.pastes[p.Hash], id)
				}
			}
		}
	}
	h.size = read
	return h.pastes
}
