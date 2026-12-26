package discover

// The files Claude Code keeps of a session in other places than its transcript, its uploads and its
// scratchpad (#11878, https://code.claude.com/docs/en/claude-directory "Application data"), by the
// name core keeps them under:
//
//	tool-results/   projects/<slug>/<session>/tool-results/: the tool outputs too large for the
//	                transcript, which only points to them
//	mcp-tasks/      projects/<slug>/<session>/mcp-tasks/: the results of MCP tasks
//	remote-control/ projects/<slug>/<session>/remote-control/: a remote-control server's own transcript of the
//	                session, and its log of it, child-logs/bridge-transcript-cse_….jsonl, whose lines name the
//	                session. Both once the session ended, since they are sent whole at each change
//	set-aside/      projects/<slug>/<session>.orphaned-….jsonl and <session>.jsonl.superseded-…: earlier
//	                transcripts of the session
//	plans/          plans/<name>.md and plans/<name>-agent-….md, whose name the transcript's entries have
//	                as their `slug`
//	task-lists/     tasks/<session>/ or tasks/session-<its first 8 characters>/
//	memory/         projects/<slug>/memory/, which is the project's and not a session's: it goes with the project's
//	                session whose transcript changed last, so each session keeps the memory as it was when
//	                another one took over
//	images/         the pictures a person pasted: images/ in the session's dir under TmpRoot, and
//	                image-cache/<session>/ of an older Claude Code
//
// All of them take the limits of the other files (walk).

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"golang.org/x/sys/unix"
)

var (
	// slugPattern is the name of a session's plan files.
	slugPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,99}$`)
	// childLogPattern is a remote-control server's log of one session, by the session's id on claude.ai.
	childLogPattern = regexp.MustCompile(`^bridge-transcript-(cse|session)_[A-Za-z0-9]{1,64}\.jsonl$`)
	// logSession is where a line of such a log names its session on this machine.
	logSession = regexp.MustCompile(`"session_id":"([0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12})"`)
)

// beside is the files that Claude Code keeps of the session beside its transcript and in its config
// dir. A dir that is a symlink is not read, nor is anything under one.
func (s *Scanner) beside(ctx context.Context, id string, live bool, p place) []File {
	var out []File
	if p.transcript != "" {
		if project := filepath.Dir(p.transcript); isDir(project) {
			if own := filepath.Join(project, id); isDir(own) {
				out = append(out, s.walk(ctx, id, live, project, filepath.Join(own, "tool-results"), "tool-results")...)
				out = append(out, s.walk(ctx, id, live, project, filepath.Join(own, "mcp-tasks"), "mcp-tasks")...)
				if !live {
					out = append(out, s.walk(ctx, id, live, project, filepath.Join(own, "remote-control"), "remote-control")...)
				}
			}
			out = append(out, s.matching(id, live, project, "set-aside", id+".orphaned-*.jsonl", id+".jsonl.superseded-*")...)
			if s.newest[project] == id {
				out = append(out, s.walk(ctx, id, live, project, filepath.Join(project, "memory"), "memory")...)
			}
		}
	}
	if p.dir == "" {
		return out
	}
	if slug := s.heads[p.transcript].slug; slug != "" {
		if plans := filepath.Join(p.dir, "plans"); isDir(plans) {
			out = append(out, s.matching(id, live, plans, "plans", slug+".md", slug+"-agent-*.md")...)
		}
	}
	if lists := filepath.Join(p.dir, "tasks"); isDir(lists) {
		for _, name := range []string{id, "session-" + id[:8]} {
			out = append(out, s.walk(ctx, id, live, lists, filepath.Join(lists, name), "task-lists/"+name)...)
		}
	}
	if logs := filepath.Join(p.dir, "child-logs"); !live && isDir(logs) {
		if names := s.childLogs(logs)[id]; len(names) > 0 {
			out = append(out, s.matching(id, live, logs, "remote-control", names...)...)
		}
	}
	if cache := filepath.Join(p.dir, "image-cache"); isDir(cache) {
		out = append(out, s.walk(ctx, id, live, cache, filepath.Join(cache, id), "images")...)
	}
	return out
}

// matching is the regular files of dir, itself no symlink, whose names match a pattern, as
// <prefix>/<name>. A pattern holds nothing of the machine's but an id or a slugPattern.
func (s *Scanner) matching(id string, live bool, dir, prefix string, patterns ...string) []File {
	entries, err := s.names(dir)
	if err != nil {
		return nil
	}
	var out []File
	for _, name := range entries {
		wanted := false
		for _, pattern := range patterns {
			ok, _ := filepath.Match(pattern, name)
			wanted = wanted || ok
		}
		if !wanted || !segment.MatchString(name) || strings.HasSuffix(name, " ") {
			continue
		}
		path := filepath.Join(dir, name)
		st, err := os.Lstat(path)
		if err != nil || !st.Mode().IsRegular() || st.Size() == 0 {
			continue
		}
		if st.Size() > s.o.FileMax {
			s.skip(path, "it is larger than the upload limit")
			s.unsendable[id]++
			continue
		}
		out = append(out, File{SessionID: id, Path: prefix + "/" + name, Abs: path, Root: dir, Live: live, MediaType: mediaTypeOf(name),
			Size: st.Size(), ModTime: st.ModTime(), Ino: uint64(inode(st))})
	}
	return out
}

// childLogs is the names of the logs in dir by the session each is of, read once a scan. A log whose
// start names no session is left out.
func (s *Scanner) childLogs(dir string) map[string][]string {
	if logs, ok := s.logs[dir]; ok {
		return logs
	}
	logs := map[string][]string{}
	s.logs[dir] = logs
	names, _ := s.names(dir)
	for _, name := range names {
		if !childLogPattern.MatchString(name) {
			continue
		}
		f, err := openLeaf(unix.AT_FDCWD, filepath.Join(dir, name), name)
		if err != nil {
			continue
		}
		b, err := readAt(f, 0, tailMax)
		_ = f.Close()
		if err != nil {
			continue
		}
		if m := logSession.FindSubmatch(b); m != nil {
			id := strings.ToLower(string(m[1]))
			logs[id] = append(logs[id], name)
		}
	}
	return logs
}

// names is the names in dir that are no session's transcript, read once a scan: a project's dir and
// plans/ hold a file or more for each of thousands of sessions.
func (s *Scanner) names(dir string) ([]string, error) {
	if names, ok := s.listed[dir]; ok {
		return names, nil
	}
	d, err := os.Open(dir)
	if err != nil {
		return nil, err
	}
	defer d.Close()
	all, err := d.Readdirnames(-1)
	if err != nil {
		return nil, err
	}
	names := []string{}
	for _, name := range all {
		if !uuidPattern.MatchString(strings.TrimSuffix(name, ".jsonl")) {
			names = append(names, name)
		}
	}
	s.listed[dir] = names
	return names, nil
}

// lastSlug is the last slug the entries in b name, or "".
func lastSlug(b []byte) string {
	lines := bytes.Split(b, []byte("\n"))
	for i := len(lines) - 1; i >= 0; i-- {
		if !bytes.Contains(lines[i], []byte(`"slug"`)) {
			continue
		}
		var e struct {
			Slug string `json:"slug"`
		}
		if json.Unmarshal(lines[i], &e) == nil && slugPattern.MatchString(e.Slug) {
			return e.Slug
		}
	}
	return ""
}
