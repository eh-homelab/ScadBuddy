// Package discover finds the Claude Code sessions on this machine, live and ended, the facts
// the session registry keeps about each, and the files of each that fleetd uploads (spec
// 2026-11-26-fleet-session-registry-and-rotator-design §6.3, §6.4, §6.6; #8612). It reads
// session files, /proc, the transcripts under projects/ (an ended session's cwd from a
// transcript's start, a continued-in entry from its end), history.jsonl's paste hashes, git's
// answers and one field of .credentials.json. It never reads a token.
package discover

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/tmux"
)

// Row is one live session: the body of
// PUT …/fleet-rotator/machines/{machine_id}/sessions/{session_id}. An empty optional field
// is left out, which core reads as "none". Every field is a string or an int, so two rows
// compare with ==.
type Row struct {
	SessionID string `json:"-"`
	// Live is false for a session whose process has ended: it names no pid or procStart.
	Live           bool   `json:"live"`
	PID            int    `json:"pid,omitempty"`
	ProcStart      string `json:"proc_start,omitempty"`
	Cwd            string `json:"cwd,omitempty"`
	ConfigDir      string `json:"config_dir"`
	TranscriptPath string `json:"transcript_path,omitempty"`
	GitRemote      string `json:"git_remote,omitempty"`
	GitBranch      string `json:"git_branch,omitempty"`
	WorktreeRoot   string `json:"worktree_root,omitempty"`
	GitHead        string `json:"git_head,omitempty"`
	CCVersion      string `json:"cc_version,omitempty"`
	Kind           string `json:"kind,omitempty"`
	Entrypoint     string `json:"entrypoint,omitempty"`
	Name           string `json:"name,omitempty"`
	Status         string `json:"status,omitempty"`
	AccountUUID    string `json:"account_uuid,omitempty"`
	// ContinuedIn is the session this one continued in: its transcript's continued-in entry.
	ContinuedIn string `json:"continued_in_session_id,omitempty"`
	// TmuxPane is the tmux pane that shows a live session (TMUX_PANE in TerminalPID's environment, #9413).
	// Its socket stays on the machine: fleetd finds the pane again at each send.
	TmuxPane string `json:"tmux_pane,omitempty"`
	// Job is a background session's job id, which `claude attach` takes. It stays on the machine.
	Job string `json:"-"`
}

// KindBackground is the kind of a session `claude --bg` started: Claude Code's daemon runs it on a
// terminal of its own, and a person sees it through an attach client.
const KindBackground = "bg"

// TerminalPID is the process whose terminal shows the live session: the session's own, or a
// background session's attach client, 0 when no client is attached or a program runs it (Piped).
func (r Row) TerminalPID(procRoot string) int {
	switch {
	case r.Kind == KindBackground && r.Job != "":
		return tmux.AttachClients(procRoot)[r.Job]
	case r.Kind == KindBackground, Piped(r.Entrypoint):
		return 0
	}
	return r.PID
}

// Piped is whether a program runs a session of this entrypoint and talks to it through pipes
// (`sdk-cli`: a `claude remote-control` server; `sdk-py`: the Agent SDK). Such a session has no
// terminal of its own: the pane its environment names is the one that program was started in
// (#11596). Only `cli`, and a Claude Code too old to write an entrypoint, is a person's terminal.
func Piped(entrypoint string) bool { return entrypoint != "" && entrypoint != "cli" }

// Options say where to look.
type Options struct {
	// ConfigDirs are Claude Code config dirs, such as ~/.claude.
	ConfigDirs []string
	// ProcRoot is /proc; a test gives a fake one.
	ProcRoot string
	// GitTimeout bounds each git command.
	GitTimeout time.Duration
	// TmpRoot is /tmp/claude-<uid> (DefaultTmpRoot): the sessions' scratchpads and task
	// outputs. Empty reads none.
	TmpRoot string
	// FileMax is the largest session file to upload (DefaultFileMax when 0).
	FileMax int64
	// FullEvery is how often Scanner reads the ended sessions (DefaultFullEvery when 0).
	FullEvery time.Duration
}

// The limits and forms core's registry accepts (tools/go/core/internal/fleet/registry.go,
// putMachine and putSession). A value that would fail them is left out, so one odd field
// never loses the whole row. ../../testdata/registry-vectors.json holds values core takes
// and values it refuses; core's registry tests and this package's tests both read it, so the
// cleaners below and core's checks cannot drift apart.
var (
	uuidPattern    = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)
	controlPattern = regexp.MustCompile(`[\x00-\x1f\x7f\x{80}-\x{9f}]`)
	versionPattern = regexp.MustCompile(`^[0-9A-Za-z.+_-]{1,64}$`)
	procPattern    = regexp.MustCompile(`^[0-9]{1,20}$`)
	headPattern    = regexp.MustCompile(`^[0-9a-f]{40}([0-9a-f]{24})?$`)
	jobPattern     = regexp.MustCompile(`^[0-9A-Za-z][0-9A-Za-z_-]{0,63}$`)
	scpPattern     = regexp.MustCompile(`^[A-Za-z0-9._-]+@[A-Za-z0-9_][A-Za-z0-9.-]*:[^-:]`)
)

const (
	pathMax = 4096
	pidMax  = 1 << 22
)

// plain is s when it is a text of at most max characters with no control character, else "".
func plain(s string, max int) string {
	if s == "" || len([]rune(s)) > max || controlPattern.MatchString(s) || !strings.ContainsFunc(s, func(r rune) bool { return r != ' ' }) {
		return ""
	}
	return s
}

// absolute is p when it is an absolute path core accepts, else "".
func absolute(p string) string {
	if !strings.HasPrefix(p, "/") || len(p) > pathMax || controlPattern.MatchString(p) {
		return ""
	}
	return p
}

func match(re *regexp.Regexp, s string) string {
	if re.MatchString(s) {
		return s
	}
	return ""
}

// The cleaners: each is a field's value as fleetd sends it, or "" when core would refuse it.
// A required field that cleans to "" loses the row (a session) or gets a stand-in (a
// machine's).

func sessionID(s string) string      { return strings.ToLower(match(uuidPattern, s)) }
func validPID(pid int) bool          { return pid >= 1 && pid <= pidMax }
func cleanProcStart(s string) string { return match(procPattern, s) }
func cleanBranch(s string) string    { return plain(s, 255) }
func cleanHead(s string) string      { return match(headPattern, s) }
func cleanVersion(s string) string   { return match(versionPattern, s) }
func cleanLabel(s string) string     { return plain(s, 40) } // kind, entrypoint and status
func cleanName(s string) string      { return plain(s, 200) }
func cleanAccount(s string) string   { return strings.ToLower(match(uuidPattern, s)) }
func cleanHostname(s string) string  { return plain(s, 253) }
func cleanOS(s string) string        { return plain(s, 100) }
func cleanOSUser(s string) string    { return plain(s, 64) }

// MachineID is the hex SHA-256 of the machine id in path (/etc/machine-id) and the OS user,
// joined by ':' (a user name never holds one). The raw id never leaves this function.
func MachineID(path, user string) (string, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	id := strings.TrimSpace(string(raw))
	if id == "" {
		return "", errors.New("the machine id file is empty")
	}
	if user == "" {
		return "", errors.New("no OS user name")
	}
	sum := sha256.Sum256([]byte(id + ":" + user))
	return hex.EncodeToString(sum[:]), nil
}

// Live says whether pid runs and started at procStart: field 22 of /proc/<pid>/stat,
// so a reused pid is not taken for the session.
func Live(procRoot string, pid int, procStart string) bool {
	return pid > 0 && procStart != "" && startOf(procRoot, pid) == procStart
}

// StartOf is when pid started, as a session file's procStart names it, or "".
func StartOf(procRoot string, pid int) string { return startOf(procRoot, pid) }

// startOf is when pid started, field 22 of /proc/<pid>/stat, or "".
func startOf(procRoot string, pid int) string {
	b, err := os.ReadFile(filepath.Join(procRoot, strconv.Itoa(pid), "stat"))
	if err != nil {
		return ""
	}
	// Field 2, comm, is in parentheses and may hold spaces and ')': the fields after the
	// last ')' start at field 3.
	i := bytes.LastIndexByte(b, ')')
	if i < 0 {
		return ""
	}
	fields := strings.Fields(string(b[i+1:]))
	const start = 22 - 3
	if len(fields) <= start {
		return ""
	}
	return fields[start]
}

// Slug is Claude Code's name for a cwd's directory under projects/: every character that
// is not an ASCII letter or digit becomes '-' (Claude Code 2.1.332's code, read
// 2026-11-26; it matches every name under this machine's ~/.claude/projects).
func Slug(cwd string) string {
	b := []byte(cwd)
	for i, c := range b {
		if !('a' <= c && c <= 'z' || 'A' <= c && c <= 'Z' || '0' <= c && c <= '9') {
			b[i] = '-'
		}
	}
	// A multi-byte character is one '-' per UTF-16 unit in JavaScript; this module sends
	// only what it finds on disk, so a mismatch only leaves the path out.
	return string(b)
}

// slugMax is where Claude Code cuts a long slug and adds '-' and a hash of the cwd.
const slugMax = 200

// TranscriptPath is <configDir>/projects/<slug>/<sessionID>.jsonl when that file exists,
// else "". A slug longer than slugMax is found by its cut prefix. Only names are read.
func TranscriptPath(configDir, cwd, sessionID string) string {
	projects := filepath.Join(configDir, "projects")
	name := sessionID + ".jsonl"
	slug := Slug(cwd)
	if len(slug) <= slugMax {
		p := filepath.Join(projects, slug, name)
		if isFile(p) {
			return p
		}
		return ""
	}
	entries, err := os.ReadDir(projects)
	if err != nil {
		return ""
	}
	prefix := slug[:slugMax] + "-"
	for _, e := range entries {
		if e.IsDir() && strings.HasPrefix(e.Name(), prefix) {
			if p := filepath.Join(projects, e.Name(), name); isFile(p) {
				return p
			}
		}
	}
	return ""
}

func isFile(p string) bool {
	st, err := os.Stat(p)
	return err == nil && st.Mode().IsRegular()
}

// AccountUUID is claudeAiOauth.accountUuid in <configDir>/.credentials.json, or "".
func AccountUUID(configDir string) string {
	account, _ := loginOf(configDir)
	return account
}

// LoginIdentity names configDir's login by its account and organization, or is "" when the login does
// not name its account.
func LoginIdentity(configDir string) string {
	account, org := loginOf(configDir)
	if account == "" {
		return ""
	}
	return account + "|" + org
}

// loginOf decodes only accountUuid and organizationUuid of <configDir>/.credentials.json; the tokens
// beside them are skipped by the decoder. Nothing here logs.
func loginOf(configDir string) (account, org string) {
	b, err := os.ReadFile(filepath.Join(configDir, ".credentials.json"))
	if err != nil {
		return "", ""
	}
	var f struct {
		ClaudeAiOauth struct {
			AccountUUID      string `json:"accountUuid"`
			OrganizationUUID string `json:"organizationUuid"`
		} `json:"claudeAiOauth"`
	}
	if json.Unmarshal(b, &f) != nil {
		return "", ""
	}
	return cleanAccount(f.ClaudeAiOauth.AccountUUID), cleanAccount(f.ClaudeAiOauth.OrganizationUUID)
}

// Git is a cwd's git facts; empty outside a repo.
type Git struct {
	Remote, Branch, Root, Head string
}

// GitFacts runs git in dir, each command bounded by timeout: the worktree root, HEAD, the
// branch (none when detached) and origin's URL (else the first remote's), cleaned by
// CleanRemote.
func GitFacts(ctx context.Context, dir string, timeout time.Duration) Git {
	var g Git
	out, ok := git(ctx, dir, timeout, "rev-parse", "--show-toplevel", "HEAD", "--abbrev-ref", "HEAD")
	if lines := strings.Split(out, "\n"); ok && len(lines) == 3 {
		g.Root, g.Head = lines[0], lines[1]
		if lines[2] != "HEAD" {
			g.Branch = lines[2]
		}
	} else if out, ok := git(ctx, dir, timeout, "rev-parse", "--show-toplevel"); ok {
		// A repo with no commit yet has no HEAD.
		g.Root = out
	} else {
		return Git{}
	}
	if out, ok := git(ctx, dir, timeout, "config", "--get-regexp", `^remote\..*\.url$`); ok {
		var first string
		for _, line := range strings.Split(out, "\n") {
			key, value, _ := strings.Cut(line, " ")
			if key == "remote.origin.url" {
				first = value
				break
			}
			if first == "" {
				first = value
			}
		}
		g.Remote = CleanRemote(first)
	}
	g.Root = absolute(g.Root)
	g.Head = cleanHead(g.Head)
	g.Branch = cleanBranch(g.Branch)
	return g
}

func git(ctx context.Context, dir string, timeout time.Duration, args ...string) (string, bool) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "git", append([]string{"-C", dir}, args...)...)
	// No prompt, no lock taken for a read, and C messages.
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0", "GIT_OPTIONAL_LOCKS=0", "LC_ALL=C")
	cmd.WaitDelay = time.Second
	out, err := cmd.Output()
	if err != nil {
		return "", false
	}
	return strings.TrimSpace(string(out)), true
}

// CleanRemote is remote with no secret, in a form core keeps, or "" when it has none. A
// URL loses its user info, query and fragment, and must be http(s), ssh or git. The
// scp-like user@host:path keeps its user name (such as git@), which core requires and
// which holds no password; one with a password is dropped.
func CleanRemote(remote string) string {
	if remote == "" || strings.Contains(remote, `\`) {
		return ""
	}
	if !strings.Contains(remote, "://") {
		if scpPattern.MatchString(remote) && !strings.ContainsAny(remote, "?#") {
			return plain(remote, 2048)
		}
		return ""
	}
	u, err := url.Parse(remote)
	if err != nil || u.Opaque != "" || u.Host == "" || strings.HasPrefix(u.Host, "-") {
		return ""
	}
	switch u.Scheme {
	case "http", "https", "ssh", "git":
	default:
		return ""
	}
	u.User, u.RawQuery, u.ForceQuery, u.Fragment, u.RawFragment = nil, "", false, "", ""
	return plain(u.String(), 2048)
}

// procStart is a session file's procStart: a string of digits (seen on disk), or a number.
type procStart string

func (p *procStart) UnmarshalJSON(b []byte) error {
	var s string
	if json.Unmarshal(b, &s) == nil {
		*p = procStart(s)
		return nil
	}
	var n json.Number
	if err := json.Unmarshal(b, &n); err != nil {
		return err
	}
	*p = procStart(n.String())
	return nil
}

// sessionFile is the part of <config dir>/sessions/<pid>.json this service reads.
type sessionFile struct {
	PID        int       `json:"pid"`
	SessionID  string    `json:"sessionId"`
	Cwd        string    `json:"cwd"`
	ProcStart  procStart `json:"procStart"`
	Version    string    `json:"version"`
	Kind       string    `json:"kind"`
	Entrypoint string    `json:"entrypoint"`
	Name       string    `json:"name"`
	Status     string    `json:"status"`
	JobID      string    `json:"jobId"`
}

// SessionNow is what the session file of live process pid says now: the session it runs and its
// status. ok is false when the file does not read or names another start of that pid.
func SessionNow(configDir string, pid int, start string) (session, status string, ok bool) {
	session, status, _, ok = SessionAt(configDir, pid, start)
	return session, status, ok
}

// SessionAt is SessionNow with the session's folder.
func SessionAt(configDir string, pid int, start string) (session, status, cwd string, ok bool) {
	b, err := os.ReadFile(filepath.Join(configDir, "sessions", strconv.Itoa(pid)+".json"))
	if err != nil {
		return "", "", "", false
	}
	var s sessionFile
	if json.Unmarshal(b, &s) != nil || string(s.ProcStart) != start {
		return "", "", "", false
	}
	return sessionID(s.SessionID), s.Status, s.Cwd, true
}

// Running are the live processes that run session, by the session files of configDir.
func Running(configDir, procRoot, session string) []int {
	var pids []int
	files, _ := filepath.Glob(filepath.Join(configDir, "sessions", "*.json"))
	for _, path := range files {
		b, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		var s sessionFile
		if json.Unmarshal(b, &s) == nil && sessionID(s.SessionID) == session && Live(procRoot, s.PID, string(s.ProcStart)) {
			pids = append(pids, s.PID)
		}
	}
	return pids
}

// StatusWaiting is Claude Code's status of a session that waits for the person's answer.
const StatusWaiting = "waiting"

// resuming are the rows of the processes that were told to resume a session in a tmux pane and
// have not opened it: Claude Code asks something first, such as whether to resume from a summary.
// Without a row nobody could see or answer that question from the Fleet page. A process or a
// session that rows holds is left out, and so is one of a config dir fleetd does not read.
func resuming(ctx context.Context, o Options, clients map[string]int, rows []Row) []Row {
	var out []Row
	for name, pid := range clients {
		id := sessionID(name)
		if id == "" || slices.ContainsFunc(rows, func(r Row) bool { return r.SessionID == id || r.PID == pid }) {
			continue
		}
		dir := configDirOf(o.ProcRoot, pid)
		i := slices.IndexFunc(o.ConfigDirs, func(d string) bool { return filepath.Clean(d) == dir })
		link, err := os.Readlink(filepath.Join(o.ProcRoot, strconv.Itoa(pid), "cwd"))
		cwd := absolute(link)
		start := startOf(o.ProcRoot, pid)
		if i < 0 || err != nil || cwd == "" || start == "" {
			continue
		}
		dir = o.ConfigDirs[i]
		g := GitFacts(ctx, cwd, o.GitTimeout)
		pane, _ := tmux.PaneOf(o.ProcRoot, pid)
		out = append(out, Row{
			TmuxPane:       pane.ID,
			SessionID:      id,
			Live:           true,
			PID:            pid,
			ProcStart:      start,
			Cwd:            cwd,
			ConfigDir:      dir,
			TranscriptPath: absolute(TranscriptPath(dir, cwd, id)),
			GitRemote:      g.Remote,
			GitBranch:      g.Branch,
			WorktreeRoot:   g.Root,
			GitHead:        g.Head,
			Kind:           "interactive",
			Entrypoint:     "cli",
			Status:         StatusWaiting,
			AccountUUID:    AccountUUID(dir),
		})
	}
	return out
}

// configDirOf is the config dir pid's Claude Code uses: CLAUDE_CONFIG_DIR in its environment, else
// .claude in its HOME.
func configDirOf(procRoot string, pid int) string {
	b, err := os.ReadFile(filepath.Join(procRoot, strconv.Itoa(pid), "environ"))
	if err != nil {
		return ""
	}
	home := ""
	for _, kv := range bytes.Split(b, []byte{0}) {
		if v, ok := bytes.CutPrefix(kv, []byte("CLAUDE_CONFIG_DIR=")); ok && len(v) > 0 {
			return filepath.Clean(string(v))
		}
		if v, ok := bytes.CutPrefix(kv, []byte("HOME=")); ok && len(v) > 0 {
			home = filepath.Join(string(v), ".claude")
		}
	}
	return home
}

// Scan reads every config dir's sessions and returns a row for each live one, ordered by
// session id. A file it cannot read or parse is skipped.
func Scan(ctx context.Context, o Options) []Row {
	var rows []Row
	clients := tmux.ReadClients(o.ProcRoot)
	for _, dir := range o.ConfigDirs {
		account := AccountUUID(dir)
		files, _ := filepath.Glob(filepath.Join(dir, "sessions", "*.json"))
		for _, path := range files {
			b, err := os.ReadFile(path)
			if err != nil {
				continue
			}
			var s sessionFile
			if json.Unmarshal(b, &s) != nil {
				continue
			}
			start := cleanProcStart(string(s.ProcStart))
			cwd := absolute(s.Cwd)
			id := sessionID(s.SessionID)
			if id == "" || !validPID(s.PID) || start == "" ||
				cwd == "" || absolute(dir) == "" || !Live(o.ProcRoot, s.PID, start) {
				continue
			}
			g := GitFacts(ctx, cwd, o.GitTimeout)
			job, shownBy := match(jobPattern, s.JobID), s.PID
			switch {
			case s.Kind == KindBackground:
				// Its own environment may name the pane its daemon was started from.
				shownBy = clients.Attached[job]
			case Piped(s.Entrypoint):
				shownBy = 0
			}
			pane, _ := tmux.PaneOf(o.ProcRoot, shownBy)
			rows = append(rows, Row{
				TmuxPane:       pane.ID,
				Job:            job,
				SessionID:      id,
				Live:           true,
				PID:            s.PID,
				ProcStart:      start,
				Cwd:            cwd,
				ConfigDir:      dir,
				TranscriptPath: absolute(TranscriptPath(dir, s.Cwd, s.SessionID)),
				GitRemote:      g.Remote,
				GitBranch:      g.Branch,
				WorktreeRoot:   g.Root,
				GitHead:        g.Head,
				CCVersion:      cleanVersion(s.Version),
				Kind:           cleanLabel(s.Kind),
				Entrypoint:     cleanLabel(s.Entrypoint),
				Name:           cleanName(s.Name),
				Status:         cleanLabel(s.Status),
				AccountUUID:    account,
			})
		}
	}
	rows = append(rows, resuming(ctx, o, clients.Resuming, rows)...)
	sort.Slice(rows, func(i, j int) bool {
		if rows[i].SessionID != rows[j].SessionID {
			return rows[i].SessionID < rows[j].SessionID
		}
		return rows[i].ConfigDir < rows[j].ConfigDir
	})
	return rows
}
