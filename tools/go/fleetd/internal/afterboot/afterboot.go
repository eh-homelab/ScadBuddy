// Package afterboot opens the machine's sessions again after it rebooted (#11817, spec
// 2026-12-01-fleet-tmux-sessions-design §5g). Seen keeps on disk which sessions run, with the kernel's
// boot id; when fleetd starts under another boot id, those are the ones the reboot ended, and Step
// opens them in tmux, a few at a time.
//
// So that two processes do not write one conversation, one that any process runs is left to it (Step),
// and a session of a Remote Control server whose folder is on core's list is left to the server that
// internal/remotecontrol starts there: Claude Code brings its sessions back.
package afterboot

import (
	"cmp"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
	"log/slog"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/remotecontrol"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/statefile"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/tmux"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/tmuxcmd"
)

const (
	// endedWithin is how long a session that ended stays on the list. A shutdown ends the sessions
	// before fleetd, or after it: systemd gives a user's services 90 s to stop.
	endedWithin = 3 * time.Minute
	// seenWithin is how long before the machine went down fleetd's last scan may be. After a longer time
	// nobody knows which sessions still ran, so none opens. A slow shutdown goes on after fleetd stopped.
	seenWithin = 15 * time.Minute
	// seenEvery is how often the file gets a new SeenAt when nothing else in it changes.
	seenEvery = time.Minute
	// waitsFor is how long after the boot a session may wait to be opened, such as for core.
	waitsFor = 24 * time.Hour
	// atOnce is how many sessions may be on their way at a time, so a boot does not start them all.
	atOnce = 3
	// openWithin is how long an opened session may take to run before it is given up. Its tmux session
	// stays, and shows why.
	openWithin = 2 * time.Minute
	// tries is how often a session is opened whose tmux session did not stay.
	tries = 3
)

// session is one to open again after a reboot.
type session struct {
	Cwd       string `json:"cwd"`
	ConfigDir string `json:"config_dir"`
	// Job is a background session's job id.
	Job string `json:"job,omitempty"`
	// Flags are the options it was started with that a resume must get again. Unknown says that it
	// had one that fleetd cannot give: without it, it could be allowed more than before.
	Flags   []string `json:"flags,omitempty"`
	Unknown bool     `json:"unknown_flags,omitempty"`
	// Server is the folder of the Remote Control server that ran it.
	Server string `json:"server,omitempty"`
	PID    int    `json:"pid,omitempty"`
	Start  string `json:"start,omitempty"`
	// Ended is when a scan first missed it.
	Ended time.Time `json:"ended,omitzero"`
	// Waits is when the start after the reboot put it among those to open.
	Waits time.Time `json:"waits,omitzero"`
	// Tries, Tmux and At are Step's: how often it was opened, and the last time where and when.
	Tries int       `json:"tries,omitempty"`
	Tmux  string    `json:"tmux,omitempty"`
	At    time.Time `json:"at,omitzero"`
}

// state is the file. Both maps are by session id.
type state struct {
	Boot string `json:"boot_id"`
	// SeenAt is when a scan last came, give or take seenEvery.
	SeenAt time.Time `json:"seen_at,omitzero"`
	// Running are the sessions that run since Boot.
	Running map[string]session `json:"running"`
	// Reopen are the ones that ran before it and are not open again yet.
	Reopen map[string]session `json:"reopen,omitempty"`
}

// Options configure a Keeper.
type Options struct {
	Tmux tmux.Runner
	// ProcRoot is /proc; a test gives a fake one.
	ProcRoot string
	Home     string
	// StateFile keeps the sessions across the reboot.
	StateFile string
	// Off (fleetd --no-tmux) opens nothing.
	Off bool
	// LookPath finds a binary on PATH (exec.LookPath unless a test sets it).
	LookPath func(string) (string, error)
	// BootID is the kernel's boot id, "" when it does not read; a test sets it.
	BootID func() string
	// WentDown is when the boot of that id ended, zero when that is not known; a test sets it.
	WentDown func(bootID string) time.Time
	// Now is time.Now unless a test sets it.
	Now func() time.Time
}

// Keeper knows the sessions. The scan calls Seen, and the rescan poll Step.
type Keeper struct {
	o     Options
	mu    sync.Mutex
	st    state
	ready bool
	saved state
}

// New is a Keeper.
func New(o Options) *Keeper {
	if o.ProcRoot == "" {
		o.ProcRoot = "/proc"
	}
	if o.LookPath == nil {
		o.LookPath = exec.LookPath
	}
	if o.BootID == nil {
		o.BootID = func() string {
			b, _ := os.ReadFile("/proc/sys/kernel/random/boot_id")
			return strings.TrimSpace(string(b))
		}
	}
	if o.WentDown == nil {
		o.WentDown = wentDown
	}
	if o.Now == nil {
		o.Now = time.Now
	}
	return &Keeper{o: o}
}

// wentDown is the time of the journal's last entry of that boot. Where the journal has none, it is the
// start of this boot, which is later: then a machine that was off for long opens nothing.
func wentDown(bootID string) time.Time {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if b, err := exec.CommandContext(ctx, "journalctl", "--quiet", "--no-pager", "-b", strings.ReplaceAll(bootID, "-", ""), "-n", "1", "-o", "json").Output(); err == nil {
		var entry struct {
			At string `json:"__REALTIME_TIMESTAMP"`
		}
		if json.Unmarshal(b, &entry) == nil {
			if us, err := strconv.ParseInt(entry.At, 10, 64); err == nil {
				return time.UnixMicro(us)
			}
		}
	}
	b, _ := os.ReadFile("/proc/stat")
	for line := range strings.Lines(string(b)) {
		if at, ok := strings.CutPrefix(line, "btime "); ok {
			if s, err := strconv.ParseInt(strings.TrimSpace(at), 10, 64); err == nil {
				return time.Unix(s, 0)
			}
		}
	}
	return time.Time{}
}

// load reads the file once, and after a reboot moves what ran to what waits to be opened.
func (k *Keeper) load() bool {
	if k.ready {
		return true
	}
	boot := k.o.BootID()
	if boot == "" {
		return false
	}
	var st state
	b, err := os.ReadFile(k.o.StateFile)
	if err == nil {
		err = json.Unmarshal(b, &st)
	}
	if err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			slog.Error("fleetd: the list of running sessions does not read; fleetd opens none of an earlier boot", "file", k.o.StateFile, "err", err)
		}
		st = state{}
	}
	if st.Reopen == nil {
		st.Reopen = map[string]session{}
	}
	if st.Running == nil || st.Boot != boot {
		if len(st.Running)+len(st.Reopen) > 0 {
			if down := k.o.WentDown(st.Boot); down.IsZero() || down.Sub(st.SeenAt) > seenWithin {
				slog.Warn("fleetd: fleetd did not run right before the reboot, so the sessions it saw last stay closed",
					"sessions", len(st.Running)+len(st.Reopen), "seen_at", st.SeenAt, "went_down", down)
				st.Running, st.Reopen = nil, map[string]session{}
			}
		}
		for id, s := range st.Running {
			s.Waits = k.o.Now()
			st.Reopen[id] = s
		}
		for id, s := range st.Reopen { // From two boots ago: its tmux session is gone too.
			s.Tries, s.Tmux, s.At = 0, "", time.Time{}
			st.Reopen[id] = s
		}
		if len(st.Reopen) > 0 {
			slog.Info("fleetd: the machine rebooted; the sessions that ran before are to be opened again", "sessions", len(st.Reopen))
		}
		st.Boot, st.Running = boot, map[string]session{}
	}
	k.st, k.ready = st, true
	return true
}

// save writes the file when it changed.
func (k *Keeper) save() bool {
	if reflect.DeepEqual(k.st, k.saved) {
		return true
	}
	b, err := json.Marshal(k.st)
	if err == nil {
		err = statefile.Write(k.o.StateFile, b)
	}
	if err != nil {
		slog.Error("fleetd: writing the list of running sessions failed; a reboot now may lose some", "file", k.o.StateFile, "err", err)
		return false
	}
	k.saved = state{Boot: k.st.Boot, SeenAt: k.st.SeenAt, Running: maps.Clone(k.st.Running), Reopen: maps.Clone(k.st.Reopen)}
	return true
}

// Seen takes a scan's live rows.
func (k *Keeper) Seen(rows []discover.Row) {
	k.mu.Lock()
	defer k.mu.Unlock()
	if !k.load() {
		return
	}
	now := k.o.Now()
	if now.Sub(k.st.SeenAt).Abs() >= seenEvery {
		k.st.SeenAt = now
	}
	live := map[string]bool{}
	var servers []remotecontrol.Server
	for i, r := range rows {
		// It ran since the reboot, so whoever ends it now means it.
		delete(k.st.Reopen, r.SessionID)
		s := session{Cwd: r.Cwd, ConfigDir: r.ConfigDir, PID: r.PID, Start: r.ProcStart}
		switch {
		case r.Kind == discover.KindBackground:
			s.Job = r.Job
		case discover.Piped(r.Entrypoint):
			if servers == nil {
				servers = remotecontrol.Servers(k.o.ProcRoot)
			}
			for _, sv := range servers {
				if sv.PID != r.PID && tmux.Under(k.o.ProcRoot, r.PID, sv.PID) {
					flags, ok := tmuxcmd.ServerFlags(sv.Args, sv.Dir)
					s.Server, s.Flags, s.Unknown = sv.Dir, flags, !ok
				}
			}
			if s.Server == "" {
				// A shutdown can end the server first, and leaves its session a moment longer.
				was := k.st.Running[r.SessionID]
				if was.Server == "" || was.PID != r.PID || was.Start != r.ProcStart {
					continue // Another program runs it through the Agent SDK, and may do so again.
				}
				s = was
			}
		default:
			var ok bool
			s.Flags, ok = tmuxcmd.ResumeFlags(tmux.Argv(k.o.ProcRoot, r.PID), r.Cwd)
			s.Unknown = !ok
			if !discover.Live(k.o.ProcRoot, r.PID, r.ProcStart) {
				// It ended since the scan read it, so its command line is not there either.
				if was, known := k.st.Running[r.SessionID]; known {
					s.Flags, s.Unknown = was.Flags, was.Unknown
				}
			}
		}
		live[r.SessionID] = true
		k.st.Running[rows[i].SessionID] = s
	}
	for id, s := range k.st.Running {
		if live[id] {
			continue
		}
		// /clear and /resume leave the process running another conversation.
		moved := slices.ContainsFunc(rows, func(r discover.Row) bool { return r.PID == s.PID && r.ProcStart == s.Start })
		switch {
		case moved, !s.Ended.IsZero() && now.Sub(s.Ended) > endedWithin:
			delete(k.st.Running, id)
		case s.Ended.IsZero():
			s.Ended = now
			k.st.Running[id] = s
		}
	}
	k.save()
}

// Step opens the sessions of before the reboot, as far as they may be opened now. allowed is core's
// setting, nil when core did not say; folders are core's Remote Control folders, nil when not known.
func (k *Keeper) Step(ctx context.Context, allowed *bool, folders *[]remotecontrol.Folder) {
	k.mu.Lock()
	defer k.mu.Unlock()
	if k.o.Off || !k.load() || allowed == nil || folders == nil || len(k.st.Reopen) == 0 {
		return
	}
	if !*allowed {
		slog.Info("fleetd: the sessions of before the reboot stay closed: core's setting for new sessions is off", "sessions", len(k.st.Reopen))
		k.st.Reopen = map[string]session{}
		k.save()
		return
	}
	claude, err := tmux.FindClaude(k.o.Home, k.o.LookPath)
	if err != nil {
		slog.Warn("fleetd: the sessions of before the reboot wait: Claude Code is not found", "err", err)
		return
	}
	defer k.save()
	clients := tmux.ReadClients(k.o.ProcRoot)
	onWay := 0
	var next []string
	for _, id := range slices.Sorted(maps.Keys(k.st.Reopen)) {
		s := k.st.Reopen[id]
		// giveUp says how a person opens it.
		giveUp := func(why string) {
			slog.Warn("fleetd: a session of before the reboot was not opened; `claude --resume` in its folder opens it",
				"session", id, "cwd", s.Cwd, "why", why, "tmux_session", s.Tmux)
			delete(k.st.Reopen, id)
		}
		listed, paused := false, false
		for _, f := range *folders {
			// The server's folder comes from /proc, with its links followed. A folder that is gone has none to follow.
			if s.Server != "" && cmp.Or(tmuxcmd.InHome(k.o.Home, f.Dir), filepath.Clean(f.Dir)) == filepath.Clean(s.Server) {
				listed, paused = !f.Paused, f.Paused
			}
		}
		// The files its options name may be gone since, such as one in /tmp.
		_, flagsStand := tmuxcmd.ResumeFlags(append([]string{"claude"}, s.Flags...), s.Cwd)
		st, statErr := os.Stat(s.Cwd)
		switch {
		case listed, len(discover.Running(s.ConfigDir, k.o.ProcRoot, id)) > 0, clients.Resuming[id] > 0,
			s.Job != "" && clients.Attached[s.Job] > 0:
			delete(k.st.Reopen, id)
		case k.o.Now().Sub(s.Waits) > waitsFor:
			giveUp("it waited too long after the reboot")
		case paused:
			giveUp("its Remote Control folder is paused")
		case s.Unknown, !flagsStand:
			giveUp("it was started with options fleetd cannot give again")
		case statErr != nil || !st.IsDir():
			giveUp("its folder is gone")
		case s.Job == "" && discover.TranscriptPath(s.ConfigDir, s.Cwd, id) == "":
			delete(k.st.Reopen, id) // Nothing was said in it.
		case s.Tmux != "" && k.there(ctx, s.Tmux):
			if k.o.Now().Sub(s.At) > openWithin {
				giveUp("Claude Code did not stay open; its tmux session shows why")
				continue
			}
			onWay++
		case s.Tries >= tries:
			giveUp("its tmux session did not stay")
		default:
			next = append(next, id)
		}
	}
	for _, id := range next {
		if onWay >= atOnce {
			return
		}
		onWay++
		s := k.st.Reopen[id]
		b := make([]byte, 4)
		_, _ = rand.Read(b)
		s.Tries, s.Tmux, s.At = s.Tries+1, "fleet-"+hex.EncodeToString(b), k.o.Now()
		k.st.Reopen[id] = s
		// Written before it is typed, so that a fleetd that stops between the two types it once.
		if !k.save() {
			return
		}
		line := tmux.Quote(claude)
		if s.Job != "" {
			// It starts the stopped session from its saved conversation, with the options it had
			// (https://code.claude.com/docs/en/agent-view, read 2026-12-25).
			line += " attach " + tmux.Quote(s.Job)
		} else {
			line += " --resume " + tmux.Quote(id)
			if s.Server != "" {
				line += " --remote-control"
			}
			for _, f := range s.Flags {
				line += " " + tmux.Quote(f)
			}
		}
		if err := tmux.NewSession(ctx, k.o.Tmux, s.Tmux, s.Cwd, tmuxcmd.ConfigEnv(k.o.Home, s.ConfigDir), line, ""); err != nil {
			slog.Warn("fleetd: opening a session of before the reboot failed; fleetd tries again", "session", id, "err", err)
			_ = tmux.CloseSession(ctx, k.o.Tmux, s.Tmux)
			continue
		}
		slog.Info("fleetd: opened a session of before the reboot", "session", id, "tmux_session", s.Tmux)
	}
}

func (k *Keeper) there(ctx context.Context, name string) bool {
	_, err := k.o.Tmux.Run(ctx, nil, "has-session", "-t", "="+name)
	return err == nil
}
