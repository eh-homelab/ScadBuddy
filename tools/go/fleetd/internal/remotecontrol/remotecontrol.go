// Package remotecontrol keeps one `claude remote-control` server running in each folder that a
// person listed for this machine (#11804, spec 2026-12-01-fleet-tmux-sessions-design §5f). Core's
// rescan read carries the list; Step runs at each read, never waits, and moves each folder on by at
// most one step, so a slow server holds nothing else up.
//
// A server keeps the account it registered with. When the config dir's login moves to another
// account, Step leaves the old server until each session it runs is idle, stops it, starts one under
// the new account, and opens the old one's conversations again in tmux with Remote Control on.
//
// From https://code.claude.com/docs/en/remote-control (read 2026-12-25): a server stopped with Ctrl+C
// leaves its sessions, and the next one in the same folder brings every one back for about four hours.
// So after a crash, or a change of the mode, fleetd opens no conversation itself: two processes would
// write one. The sessions are another account's after a login change, which the new server cannot
// bring back. A server started with --no-create-session-in-dir archives its sessions when it stops, so
// fleetd does not pass it.
package remotecontrol

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/registry"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/statefile"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/tmux"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/tmuxcmd"
)

// Folder is one of core's folders for this machine.
type Folder struct {
	ID  string `json:"id"`
	Dir string `json:"dir"`
	// Mode is Remote Control's --spawn: same-dir or worktree.
	Mode string `json:"mode"`
	// Paused: start nothing here, and leave what runs.
	Paused bool `json:"paused"`
}

// Status is how a folder's server stands, as core records it. Reason is a short code.
type Status struct {
	ID     string `json:"id"`
	State  string `json:"state"`
	Reason string `json:"reason,omitempty"`
}

// The states core takes.
const (
	Starting     = "starting"
	Connected    = "connected"
	NeedsPerson  = "waiting-for-person"
	NeedsIdle    = "waiting-for-idle"
	OtherServer  = "other-server"
	Failed       = "failed"
	notReopened  = "sessions-not-reopened"
	reportEvery  = 5 * time.Minute
	settledAfter = 5 * time.Minute
	// quietFor is how long a server may show neither a connection nor a known prompt before a person
	// is asked to look.
	quietFor = time.Minute
	// slowShell is how long a new tmux session's shell may take to run what was typed into it. Before
	// it passed, no process means "not yet", and nothing is started a second time.
	slowShell = 30 * time.Second
	// reopenTries is how often fleetd tries to open one conversation again.
	reopenTries = 5
)

// Core takes the report.
type Core interface {
	ReportFolders(ctx context.Context, s []Status) error
}

// HTTPCore is Core over core's fleet-rotator routes.
type HTTPCore struct {
	Client    *registry.Client
	MachineID string
}

// ReportFolders records how each folder's server stands.
func (c *HTTPCore) ReportFolders(ctx context.Context, s []Status) error {
	return c.Client.Call(ctx, http.MethodPut, "/machines/"+url.PathEscape(c.MachineID)+"/remote-folders",
		map[string]any{"folders": s}, nil)
}

// Options configure a Keeper.
type Options struct {
	Core Core
	Tmux tmux.Runner
	// ProcRoot is /proc; a test gives a fake one.
	ProcRoot string
	// Home is the user's home: a folder must be in it.
	Home string
	// ConfigDir is fleetd's first --config-dir, which the servers use.
	ConfigDir string
	// StateFile keeps, across a restart of fleetd, which servers it started.
	StateFile string
	// Off (fleetd --no-tmux) starts and stops nothing. A server that runs is still reported.
	Off bool
	// LookPath finds a binary on PATH (exec.LookPath unless a test sets it).
	LookPath func(string) (string, error)
	// Login names the config dir's login, "" when it is not known (discover.LoginIdentity unless a
	// test sets it).
	Login func(configDir string) string
	// Now is time.Now unless a test sets it.
	Now func() time.Time
}

// conversation is a session that the server of another account ran, to open again.
type conversation struct {
	ID    string `json:"id"`
	Cwd   string `json:"cwd"`
	Tries int    `json:"tries,omitempty"`
	// Tmux is the tmux session fleetd last opened for it, at At.
	Tmux string    `json:"tmux,omitempty"`
	At   time.Time `json:"at,omitzero"`
}

// server is what fleetd knows of a server it started, by its folder.
type server struct {
	Tmux string `json:"tmux"`
	Mode string `json:"mode"`
	// Login is the login it registered with, "" when it was not known.
	Login   string    `json:"login"`
	Started time.Time `json:"started"`
	// Tries counts the starts since it last stayed up for settledAfter.
	Tries int `json:"tries,omitempty"`
	// Reopen are conversations of the server before, which another account ran.
	Reopen []conversation `json:"reopen,omitempty"`
	// Lost says that a conversation could not be opened again since the last start.
	Lost bool `json:"lost,omitempty"`
	// Left is the login of the server that ran Reopen.
	Left string `json:"left,omitempty"`
}

// Keeper keeps the servers. Step is called from one goroutine.
type Keeper struct {
	o       Options
	servers map[string]*server
	ready   bool
	sent    []Status
	sentAt  time.Time
}

// New is a Keeper.
func New(o Options) *Keeper {
	if o.ProcRoot == "" {
		o.ProcRoot = "/proc"
	}
	if o.LookPath == nil {
		o.LookPath = exec.LookPath
	}
	if o.Login == nil {
		o.Login = discover.LoginIdentity
	}
	if o.Now == nil {
		o.Now = time.Now
	}
	return &Keeper{o: o, servers: map[string]*server{}}
}

// load reads the state once. One that does not read stops the Keeper until it does: without it fleetd
// cannot tell which servers are its own.
func (k *Keeper) load() bool {
	if k.ready {
		return true
	}
	b, err := os.ReadFile(k.o.StateFile)
	if err == nil {
		err = json.Unmarshal(b, &k.servers)
	}
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		slog.Error("fleetd: the Remote Control servers' state does not read; fleetd starts and stops none", "file", k.o.StateFile, "err", err)
		return false
	}
	if k.servers == nil {
		k.servers = map[string]*server{}
	}
	k.ready = true
	return true
}

// save writes the state. It is written before what it describes is done, so a fleetd that stops
// between the two forgets neither a server nor a conversation.
func (k *Keeper) save() bool {
	b, err := json.Marshal(k.servers)
	if err == nil {
		err = statefile.Write(k.o.StateFile, b)
	}
	if err != nil {
		slog.Error("fleetd: writing the Remote Control servers' state failed", "file", k.o.StateFile, "err", err)
	}
	return err == nil
}

// Step moves each folder on. folders is nil when core does not know the list, and then nothing changes.
func (k *Keeper) Step(ctx context.Context, folders *[]Folder) {
	if folders == nil {
		return
	}
	statuses := []Status{}
	if k.o.Off {
		// A server that a run without --no-tmux started may still run.
		var procs []proc
		if k.load() {
			procs = readServers(k.o.ProcRoot)
		}
		for _, f := range *folders {
			st := Status{State: Failed, Reason: "tmux-off"}
			if s := k.servers[f.Dir]; s != nil {
				if pane, _, ok := k.running(ctx, s, procs); ok {
					st = k.shows(ctx, s, pane)
				}
			}
			st.ID = f.ID
			statuses = append(statuses, st)
		}
		k.report(ctx, statuses)
		return
	}
	if !k.load() {
		return
	}
	procs := readServers(k.o.ProcRoot)
	listed := map[string]bool{}
	for _, f := range *folders {
		listed[f.Dir] = true
		s := k.keep(ctx, f, procs)
		s.ID = f.ID
		statuses = append(statuses, s)
	}
	for dir, s := range k.servers {
		if !listed[dir] {
			k.end(ctx, dir, s, procs)
		}
	}
	k.report(ctx, statuses)
}

// report sends the statuses when they changed, or reportEvery after the last. A failed one is sent at
// the next Step.
func (k *Keeper) report(ctx context.Context, s []Status) {
	if len(s) == 0 || (reflect.DeepEqual(s, k.sent) && k.o.Now().Sub(k.sentAt) < reportEvery) {
		return
	}
	if err := k.o.Core.ReportFolders(ctx, s); err != nil {
		slog.Warn("fleetd: telling core about the Remote Control servers failed; fleetd tells it again", "err", err)
		return
	}
	k.sent, k.sentAt = s, k.o.Now()
}

// tmuxName is the tmux session of the folder's server. The Fleet page derives the same name from the
// folder's id (frontend/src/components/fleet/remoteFolders.ts), to say where a prompt waits.
func tmuxName(id string) string { return "fleet-rc-" + id[:min(8, len(id))] }

// keep moves one listed folder on and says how it stands.
func (k *Keeper) keep(ctx context.Context, f Folder, procs []proc) Status {
	s := k.servers[f.Dir]
	if s != nil {
		if pane, p, ok := k.running(ctx, s, procs); ok {
			return k.tend(ctx, f, s, pane, p)
		}
	}
	if f.Paused {
		return Status{State: Failed, Reason: "paused"}
	}
	dir := tmuxcmd.InHome(k.o.Home, f.Dir)
	if dir == "" {
		return Status{State: Failed, Reason: "outside-home"}
	}
	for _, p := range procs {
		if p.cwd == dir {
			return Status{State: OtherServer}
		}
	}
	if s != nil {
		// Its server ended, or its shell did not start it yet. The wait doubles from slowShell to 5
		// minutes.
		since := k.o.Now().Sub(s.Started)
		if s.Tries > 0 && since < min(slowShell<<min(s.Tries-1, 5), 5*time.Minute) {
			if s.Tries == 1 && since < slowShell {
				return Status{State: Starting}
			}
			return Status{State: Failed, Reason: k.whyEnded(ctx, s)}
		}
	}
	return k.start(ctx, f, s, dir)
}

// start opens a server in dir, in place of s, whose server ended, when it is not nil.
func (k *Keeper) start(ctx context.Context, f Folder, s *server, dir string) Status {
	claude, err := tmux.FindClaude(k.o.Home, k.o.LookPath)
	if err != nil {
		return Status{State: Failed, Reason: "no-claude"}
	}
	if s == nil {
		s = &server{Tmux: tmuxName(f.ID)}
		k.servers[f.Dir] = s
	} else if _, _, there := k.pane(ctx, s.Tmux); there {
		// The shell the ended server left. The name is fleetd's own.
		if err := tmux.CloseSession(ctx, k.o.Tmux, s.Tmux); err != nil {
			return Status{State: Failed, Reason: "tmux-failed"}
		}
	}
	s.Mode, s.Login, s.Started, s.Lost = f.Mode, k.o.Login(k.o.ConfigDir), k.o.Now(), false
	s.Tries++
	if s.Login == s.Left {
		// The login came back before a server ran under the other: this one brings the sessions back.
		s.Reopen = nil
	}
	if !k.save() {
		return Status{State: Failed, Reason: "state-not-written"}
	}
	if err := tmux.NewSession(ctx, k.o.Tmux, s.Tmux, dir, tmuxcmd.ConfigEnv(k.o.Home, k.o.ConfigDir),
		tmux.Quote(claude)+" remote-control --spawn "+tmux.Quote(f.Mode), ""); err != nil {
		slog.Warn("fleetd: starting a Remote Control server failed", "dir", f.Dir, "err", err)
		return Status{State: Failed, Reason: tmuxcmd.ReasonOfTmux(err)}
	}
	slog.Info("fleetd: started a Remote Control server", "dir", f.Dir, "tmux_session", s.Tmux, "mode", f.Mode, "start", s.Tries)
	return Status{State: Starting}
}

// tend looks after a server that runs.
func (k *Keeper) tend(ctx context.Context, f Folder, s *server, pane tmux.Pane, p proc) Status {
	login := k.o.Login(k.o.ConfigDir)
	if s.Login == "" && login != "" {
		s.Login = login
		k.save()
	}
	moved := login != "" && login != s.Login
	if !f.Paused && (moved || f.Mode != s.Mode) {
		return k.replace(f, s, p, moved)
	}
	st := k.shows(ctx, s, pane)
	if st.State == Connected && s.Tries != 1 && k.o.Now().Sub(s.Started) >= settledAfter {
		s.Tries = 1
		k.save()
	}
	if st.State != Starting && !f.Paused && len(s.Reopen) > 0 {
		k.reopen(ctx, s)
	}
	if st.State == Connected && s.Lost {
		st.Reason = notReopened
	}
	return st
}

// replace asks the server to end once every session it runs is idle. The next Step starts another.
func (k *Keeper) replace(f Folder, s *server, p proc, moved bool) Status {
	sessions, idle := k.sessionsOf(p)
	if !idle {
		return Status{State: NeedsIdle, Reason: "sessions-busy"}
	}
	if moved {
		if len(s.Reopen) == 0 {
			s.Left = s.Login
		}
		for _, c := range sessions {
			if !slices.ContainsFunc(s.Reopen, func(o conversation) bool { return o.ID == c.ID }) {
				s.Reopen = append(s.Reopen, c)
			}
		}
	}
	// What ends now was asked to: no wait before the next start.
	s.Tries = 0
	if !k.save() {
		return Status{State: Failed, Reason: "state-not-written"}
	}
	why := "mode"
	if moved {
		why = "login"
	}
	slog.Info("fleetd: every session is idle; ending the Remote Control server to start it again", "dir", f.Dir,
		"changed", why, "sessions", len(sessions))
	k.stop(p)
	return Status{State: NeedsIdle, Reason: "restarting"}
}

// end stops the server of a folder that was taken off the list, once every session it runs is idle,
// and then forgets it. Its conversations stay on disk.
func (k *Keeper) end(ctx context.Context, dir string, s *server, procs []proc) {
	if _, p, ok := k.running(ctx, s, procs); ok {
		if _, idle := k.sessionsOf(p); idle {
			slog.Info("fleetd: ending the Remote Control server of a folder taken off the list", "dir", dir)
			k.stop(p)
		}
		return
	}
	// A login change stopped these: the person did not ask that they end.
	if len(s.Reopen) > 0 {
		k.reopen(ctx, s)
		return
	}
	if _, _, there := k.pane(ctx, s.Tmux); there {
		if err := tmux.CloseSession(ctx, k.o.Tmux, s.Tmux); err != nil {
			return
		}
	}
	delete(k.servers, dir)
	k.save()
}

// stop sends the server the signal of Ctrl+C, which leaves its sessions to be brought back. It goes
// to the server's pid, not to its process group.
func (k *Keeper) stop(p proc) {
	if !discover.Live(k.o.ProcRoot, p.pid, p.start) {
		return
	}
	if err := syscall.Kill(p.pid, syscall.SIGINT); err != nil {
		slog.Warn("fleetd: asking a Remote Control server to end failed", "pid", p.pid, "err", err)
	}
}

// reopen opens each conversation that waits, with Remote Control on, in a tmux session of its own.
// One that a process runs is left to it. Once a command line is typed for one, it is typed again only
// after its tmux session is gone: a slow shell could still run the first, and two processes would
// write one conversation.
func (k *Keeper) reopen(ctx context.Context, s *server) {
	claude, err := tmux.FindClaude(k.o.Home, k.o.LookPath)
	if err != nil {
		return
	}
	resuming := tmux.ReadClients(k.o.ProcRoot).Resuming
	for _, c := range slices.Clone(s.Reopen) {
		i := slices.IndexFunc(s.Reopen, func(o conversation) bool { return o.ID == c.ID })
		if len(discover.Running(k.o.ConfigDir, k.o.ProcRoot, c.ID)) > 0 || resuming[c.ID] > 0 {
			s.Reopen = slices.Delete(s.Reopen, i, i+1)
			continue
		}
		if c.Tmux != "" {
			if _, _, there := k.pane(ctx, c.Tmux); there {
				if k.o.Now().Sub(c.At) < 2*slowShell {
					continue
				}
				c.Tries = reopenTries // Claude Code did not stay open there. The session shows why.
			}
		}
		st, statErr := os.Stat(c.Cwd)
		gone := statErr != nil || !st.IsDir() || discover.TranscriptPath(k.o.ConfigDir, c.Cwd, c.ID) == ""
		if gone || c.Tries >= reopenTries {
			slog.Error("fleetd: a session of the Remote Control server before the login change was not opened again; `claude --resume` in its folder opens it",
				"session", c.ID, "cwd", c.Cwd, "gone", gone, "tmux_session", c.Tmux)
			s.Reopen, s.Lost = slices.Delete(s.Reopen, i, i+1), true
			continue
		}
		// It stays on the list until a process runs it, which the next Step sees.
		b := make([]byte, 4)
		_, _ = rand.Read(b)
		name := "fleet-" + hex.EncodeToString(b)
		s.Reopen[i].Tries, s.Reopen[i].Tmux, s.Reopen[i].At = c.Tries+1, name, k.o.Now()
		if !k.save() {
			return
		}
		if err := tmux.NewSession(ctx, k.o.Tmux, name, c.Cwd, tmuxcmd.ConfigEnv(k.o.Home, k.o.ConfigDir),
			tmux.Quote(claude)+" --resume "+tmux.Quote(c.ID)+" --remote-control", ""); err != nil {
			slog.Warn("fleetd: opening a session again after a login change failed; fleetd tries again", "session", c.ID, "err", err)
			_ = tmux.CloseSession(ctx, k.o.Tmux, name)
			continue
		}
		slog.Info("fleetd: opened a session again after a login change", "session", c.ID, "tmux_session", name)
	}
	k.save()
}

// proc is a running `claude remote-control`.
type proc struct {
	pid   int
	start string
	cwd   string
}

// Server is a running `claude remote-control`, the folder it runs in and the options it was given.
type Server struct {
	PID  int
	Dir  string
	Args []string
}

// Servers are the running Remote Control servers, whoever started them.
func Servers(procRoot string) []Server {
	out := []Server{}
	for _, p := range readServers(procRoot) {
		argv := tmux.Argv(procRoot, p.pid)
		if len(argv) < 2 {
			continue // It ended.
		}
		out = append(out, Server{PID: p.pid, Dir: p.cwd, Args: argv[2:]})
	}
	return out
}

// readServers are the running Remote Control servers.
func readServers(procRoot string) []proc {
	var out []proc
	for _, pid := range pids(procRoot) {
		argv := tmux.Argv(procRoot, pid)
		if len(argv) < 2 || filepath.Base(argv[0]) != "claude" {
			continue
		}
		switch argv[1] {
		case "remote-control", "rc", "remote", "sync", "bridge":
		default:
			continue
		}
		cwd, _ := os.Readlink(filepath.Join(procRoot, strconv.Itoa(pid), "cwd"))
		out = append(out, proc{pid: pid, start: discover.StartOf(procRoot, pid), cwd: cwd})
	}
	return out
}

func pids(procRoot string) []int {
	entries, _ := os.ReadDir(procRoot)
	var out []int
	for _, e := range entries {
		if pid, err := strconv.Atoi(e.Name()); err == nil {
			out = append(out, pid)
		}
	}
	return out
}

// pane is the first pane of the tmux session name and its process.
func (k *Keeper) pane(ctx context.Context, name string) (tmux.Pane, int, bool) {
	out, err := k.o.Tmux.Run(ctx, nil, "list-panes", "-s", "-t", "="+name, "-F", "#{pane_id} #{pane_pid} #{socket_path}")
	if err != nil {
		return tmux.Pane{}, 0, false
	}
	line, _, _ := strings.Cut(string(out), "\n")
	fields := strings.SplitN(line, " ", 3)
	if len(fields) != 3 {
		return tmux.Pane{}, 0, false
	}
	pid, err := strconv.Atoi(fields[1])
	return tmux.Pane{Socket: fields[2], ID: fields[0]}, pid, err == nil
}

// running is the server that runs in s's tmux session.
func (k *Keeper) running(ctx context.Context, s *server, procs []proc) (tmux.Pane, proc, bool) {
	pane, shell, ok := k.pane(ctx, s.Tmux)
	if !ok {
		return tmux.Pane{}, proc{}, false
	}
	for _, p := range procs {
		if tmux.Under(k.o.ProcRoot, p.pid, shell) {
			return pane, p, true
		}
	}
	return tmux.Pane{}, proc{}, false
}

// sessionsOf are the conversations of the sessions p runs, and whether each of them is idle. A session
// whose file does not read yet counts as busy. One with no transcript holds no conversation.
func (k *Keeper) sessionsOf(p proc) ([]conversation, bool) {
	var out []conversation
	for _, pid := range pids(k.o.ProcRoot) {
		if pid == p.pid || !slices.Contains(tmux.Argv(k.o.ProcRoot, pid), "--sdk-url") || !tmux.Under(k.o.ProcRoot, pid, p.pid) {
			continue
		}
		id, status, cwd, ok := discover.SessionAt(k.o.ConfigDir, pid, discover.StartOf(k.o.ProcRoot, pid))
		if !ok || status != "idle" {
			return nil, false
		}
		if discover.TranscriptPath(k.o.ConfigDir, cwd, id) != "" {
			out = append(out, conversation{ID: id, Cwd: cwd})
		}
	}
	return out, true
}

var (
	// After the network dropped, Claude Code 2.1.358 shows "[16:12:09] Reconnected after 46s" and no
	// "Connected" line, for as long as no session changes (seen 2026-12-26). The last of these lines counts.
	linkLine = regexp.MustCompile(`(?m)^[^A-Za-z\n]*(Connected|Reconnected after|Reconnecting)\b`)
	// Claude Code 2.1.358 asks "Trust this folder?" with a menu (measured 2026-12-25; its binary also has
	// "Trust this repository?" and "Trust this repository and your home folder?"); its documentation
	// names `Trust <directory>? [y/N]`.
	trustPrompt = regexp.MustCompile(`Trust this [^?]*\?|Trust .*\? \[y/N\]`)
)

// shows reads the server's screen. Its text is not logged or sent: the Status holds a state and a code.
func (k *Keeper) shows(ctx context.Context, s *server, pane tmux.Pane) Status {
	b, err := tmux.Capture(ctx, k.o.Tmux, pane)
	if err != nil {
		return Status{State: Starting}
	}
	// A long folder name wraps in the pane.
	text := escapes.ReplaceAllString(string(b), "")
	flat := strings.Join(strings.Fields(text), " ")
	if links := linkLine.FindAllStringSubmatch(text, -1); len(links) > 0 {
		if links[len(links)-1][1] == "Reconnecting" {
			return Status{State: Starting}
		}
		return Status{State: Connected}
	}
	switch {
	case trustPrompt.MatchString(flat):
		return Status{State: NeedsPerson, Reason: "folder-trust"}
	case strings.Contains(flat, "Enable Remote Control?"):
		return Status{State: NeedsPerson, Reason: "first-use"}
	case k.o.Now().Sub(s.Started) > quietFor:
		return Status{State: NeedsPerson, Reason: "look-at-terminal"}
	}
	return Status{State: Starting}
}

// escapes are the pane's color sequences.
var escapes = regexp.MustCompile("\x1b\\[[0-9;:]*[A-Za-z]")

// whyEnded is a code for what the ended server's screen says.
func (k *Keeper) whyEnded(ctx context.Context, s *server) string {
	if pane, _, ok := k.pane(ctx, s.Tmux); ok {
		if b, err := tmux.Capture(ctx, k.o.Tmux, pane); err == nil {
			flat := strings.Join(strings.Fields(escapes.ReplaceAllString(string(b), "")), " ")
			if strings.Contains(flat, "must be logged in to use Remote Control") {
				return "not-logged-in"
			}
		}
	}
	return "ended"
}
