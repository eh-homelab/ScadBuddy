// Command fleetd is the fleet's machine service (#7987, spec
// 2026-11-26-fleet-session-registry-and-rotator-design §6.6): it finds the live Claude Code
// sessions on this machine and keeps core's session registry up to date, and (#8612) sends
// every session, live or ended, and uploads each one's transcripts and files to core's blob
// store. `fleetd scan` prints what it would send and sends nothing.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/afterboot"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/registry"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/remotecontrol"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/report"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/rotator"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/terminal"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/tmux"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/tmuxcmd"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/update"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/upload"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/watch"
)

// DefaultAPI is the deployed ScadBuddy's API root.
const DefaultAPI = "https://scadbuddy.internal.nullreference.io/api/v1"

// version is set at build time with -ldflags "-X main.version=…"; else the VCS revision.
var version string

const (
	defaultInterval = 10 * time.Second
	defaultRefresh  = 5 * time.Minute
	// defaultUpdateInterval is how often run looks for a new release (#8588).
	defaultUpdateInterval = 15 * time.Minute
	gitTimeout            = 5 * time.Second
	// settle lets a burst of file changes end before the scan they start.
	settle = 250 * time.Millisecond
	// backlogTurn is how long loop's idle work goes on after a scan though a change waits.
	backlogTurn = 2 * time.Second
)

// stringList is a flag that may be repeated.
type stringList []string

func (s *stringList) String() string     { return strings.Join(*s, ",") }
func (s *stringList) Set(v string) error { *s = append(*s, v); return nil }

type config struct {
	Command    string
	API        string
	TokenFile  string
	ConfigDirs []string
	Interval   time.Duration
	Refresh    time.Duration
	// BackfillRate caps the ended sessions' uploads, in bytes a second; 0 is no cap.
	BackfillRate int64
	// BackfillCommits caps the ended sessions' commits, a minute; 0 is no cap.
	BackfillCommits int
	// TmpRoot is /tmp/claude-<uid>, the sessions' scratchpads and task outputs.
	TmpRoot string
	// NoUpload forces the uploads off, whatever core's setting says.
	NoUpload  bool
	Telemetry telemetryConfig
	// UpdateInterval and NoUpdate drive auto-update (#8588).
	UpdateInterval time.Duration
	NoUpdate       bool
	// StateDir and NoRotate drive the login rotator (#7989); StateDir also holds the uploaded
	// files' stats (upload.Options.DoneFile).
	StateDir string
	NoRotate bool
	// NoTmux types nothing into tmux: no /remote-control after a rotation, and every spawn and
	// send a person asks for fails (#9413).
	NoTmux bool
	// Pprof is the loopback address that serves net/http/pprof; empty serves nothing.
	Pprof string
	// Sessions are the session ids archive and unarchive take.
	Sessions []string
	// Shell is the id of the recorded shell that the command shell runs (#11495).
	Shell string
	// Wait is how long archive waits for `fleetd run` to send the sessions' files.
	Wait time.Duration
}

func defaultConfigDir() string {
	if d := os.Getenv("CLAUDE_CONFIG_DIR"); d != "" {
		return d
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ".claude"
	}
	return filepath.Join(home, ".claude")
}

// defaultStateDir is $XDG_STATE_HOME/fleetd, else ~/.local/state/fleetd.
func defaultStateDir() string {
	if d := os.Getenv("XDG_STATE_HOME"); d != "" {
		return filepath.Join(d, "fleetd")
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ".fleetd-state"
	}
	return filepath.Join(home, ".local", "state", "fleetd")
}

func homeDir() string {
	home, _ := os.UserHomeDir()
	return home
}

func defaultAPI() string {
	if v := os.Getenv("FLEETD_API"); v != "" {
		return v
	}
	return DefaultAPI
}

const usage = `fleetd keeps ScadBuddy's fleet session registry up to date for this machine.

  fleetd run  [--api <url>] [--token-file <file>] [--config-dir <dir>]... [--interval 10s] [--refresh 5m] [--backfill-rate <bytes/s>] [--backfill-commits <n/min>] [--tmp-root <dir>] [--no-upload] [--otel-endpoint <url>] [--no-telemetry] [--update-interval 15m] [--no-update] [--state-dir <dir>] [--no-rotate] [--no-tmux] [--pprof 127.0.0.1:6061]
  fleetd scan [--config-dir <dir>]...
  fleetd archive [--api <url>] [--token-file <file>] [--wait 2m] <session-id>...
  fleetd unarchive [--api <url>] [--token-file <file>] <session-id>...
  fleetd shell [--api <url>] [--token-file <file>] <shell-id>
  fleetd version

run sends the machine and its live sessions every --interval and on each change in
<config dir>/sessions: only the rows that changed, and every live row every --refresh
(except a row core refused with 422, which waits until it changes). It also sends each
ended session found under <config dir>/projects once. Uploads are off by default: only while core's setting fleet_session_files_upload is on, and
--no-upload is not given, it uploads every session's transcripts and files (uploads,
pastes, scratchpad, task and tool outputs, plans and more, never file-history) to ScadBuddy's blob store, where
they are kept in plain text: the live sessions' first, then the rest at --backfill-rate
and --backfill-commits, giving way to core when it answers slowly or is overloaded.
run also replaces itself with the newest signed fleetd release, checked every
--update-interval, and restarts in place, unless --no-update is given or this is a dev build.
run also reads each live session's transcript for credential events and sends them to
core. On a rate limit of a config dir's leased login, it moves the dir to the pool's next
login, unless --no-rotate is given.
run also runs the tmux commands a person asks for on the Fleet page (a new Claude Code session
in tmux, or text typed into a session's tmux pane), opens the live terminals a person opens
there (a tmux client of a viewer session that holds only the session's window), starts the
recorded shells a person opens there (a tmux session that runs fleetd shell), and types
/remote-control into a rotated dir's tmux sessions while core's settings allow it, unless
--no-tmux is given.
scan prints what run would send, as JSON, and sends nothing.
archive sets ScadBuddy's archive mark on this machine's sessions, by the session ids scan
prints, and unarchive clears it, as a session that runs again does. A session that still runs is
not archived. run sends an archived session's unsent files before the other ended sessions', and
archive waits up to --wait for that and says which files are still on this machine only. The mark
is ScadBuddy's own: it does not archive the session on claude.ai or in the Claude app.
shell is what run starts in tmux for a shell that a person opened on the Fleet page. It runs that
shell once, and streams its recording to ScadBuddy; it is not for typing by hand.
`

func newFlagSet(cmd string, cfg *config, dirs *stringList) *flag.FlagSet {
	set := flag.NewFlagSet("fleetd "+cmd, flag.ContinueOnError)
	if cmd == "run" || cmd == "scan" {
		set.Var(dirs, "config-dir", "a Claude Code config dir to watch; repeat for more (default $CLAUDE_CONFIG_DIR, else ~/.claude)")
	}
	if cmd != "scan" {
		set.StringVar(&cfg.API, "api", defaultAPI(), "ScadBuddy's API root, like https://host/api/v1 (default $FLEETD_API, else "+DefaultAPI+")")
		set.StringVar(&cfg.TokenFile, "token-file", os.Getenv("FLEETD_TOKEN_FILE"), "a file holding a personal access token of scope fleet from ScadBuddy's Settings › Access & security › Tokens, read again for each request (default $FLEETD_TOKEN_FILE)")
	}
	if cmd == "archive" {
		set.DurationVar(&cfg.Wait, "wait", defaultArchiveWait, "how long to wait for this machine's running fleetd to send the sessions' unsent files; 0 asks once")
	}
	if cmd == "run" {
		set.DurationVar(&cfg.Interval, "interval", defaultInterval, "how often to scan")
		set.DurationVar(&cfg.Refresh, "refresh", defaultRefresh, "how often to send every live row again, changed or not, except a row core refused with 422, which waits until it changes")
		set.Int64Var(&cfg.BackfillRate, "backfill-rate", upload.DefaultRate, "bytes a second for uploading ended sessions' files; 0 is no cap (live sessions have no rate cap)")
		set.IntVar(&cfg.BackfillCommits, "backfill-commits", upload.DefaultCommitsPerMinute, "commits a minute for uploading ended sessions' files; 0 is no cap (live sessions have no commit cap)")
		set.StringVar(&cfg.TmpRoot, "tmp-root", discover.DefaultTmpRoot(), "Claude Code's temporary dir, which holds each session's scratchpad and task outputs")
		set.BoolVar(&cfg.NoUpload, "no-upload", false, "upload no session files, whatever core's setting fleet_session_files_upload says")
		set.StringVar(&cfg.Telemetry.Endpoint, "otel-endpoint", "", "OTLP/HTTP collector base URL for traces, metrics and logs (default $OTEL_EXPORTER_OTLP_ENDPOINT, else "+telemetryDefaultEndpoint+")")
		set.BoolVar(&cfg.Telemetry.Disabled, "no-telemetry", false, "send no traces, metrics or logs")
		set.DurationVar(&cfg.UpdateInterval, "update-interval", defaultUpdateIntervalFromEnv(), "how often to look for a new signed release (default $FLEETD_UPDATE_INTERVAL, else 15m)")
		set.BoolVar(&cfg.NoUpdate, "no-update", false, "never replace this binary with a new release")
		set.StringVar(&cfg.StateDir, "state-dir", defaultStateDir(), "where the rotator keeps its leases and the leases to release, and the uploads the stats of the files already uploaded and the queue of those not sent yet (default $XDG_STATE_HOME/fleetd, else ~/.local/state/fleetd)")
		set.BoolVar(&cfg.NoRotate, "no-rotate", false, "never lease a login or write .credentials.json or .claude.json; events are still sent")
		set.BoolVar(&cfg.NoTmux, "no-tmux", false, "type nothing into tmux: no /remote-control after a rotation, and refuse every spawn, send, adopt, restart, copy, live terminal and shell a person asks for")
		set.StringVar(&cfg.Pprof, "pprof", os.Getenv("FLEETD_PPROF"), "serve Go's pprof profiles at this loopback address, like 127.0.0.1:6061; off when empty (default $FLEETD_PPROF)")
	}
	return set
}

func parse(args []string, stderr io.Writer) (config, error) {
	var cfg config
	if len(args) == 0 {
		return cfg, errors.New("no command: run, scan, archive, unarchive, shell or version")
	}
	cfg.Command = args[0]
	switch cfg.Command {
	case "-h", "-help", "--help", "help":
		fmt.Fprint(stderr, usage)
		return cfg, flag.ErrHelp
	case "version":
		return cfg, nil
	case "run", "scan", "archive", "unarchive", "shell":
	default:
		return cfg, fmt.Errorf("unknown command %q: run, scan, archive, unarchive, shell or version", cfg.Command)
	}
	var dirs stringList
	set := newFlagSet(cfg.Command, &cfg, &dirs)
	set.SetOutput(stderr)
	if err := set.Parse(args[1:]); err != nil {
		return cfg, err
	}
	if cfg.Command == "archive" || cfg.Command == "unarchive" {
		return cfg, checkArchive(&cfg, set.Args())
	}
	if cfg.Command == "shell" {
		return cfg, checkShell(&cfg, set.Args())
	}
	if set.NArg() > 0 {
		return cfg, fmt.Errorf("unexpected argument %q", set.Arg(0))
	}
	if len(dirs) == 0 {
		dirs = stringList{defaultConfigDir()}
	}
	for _, d := range dirs {
		abs, err := filepath.Abs(d)
		if err != nil {
			return cfg, err
		}
		cfg.ConfigDirs = append(cfg.ConfigDirs, abs)
	}
	if cfg.Command == "run" {
		if cfg.Interval < time.Second {
			return cfg, errors.New("--interval must be at least 1s")
		}
		if cfg.Refresh < cfg.Interval {
			return cfg, errors.New("--refresh must not be shorter than --interval")
		}
		if cfg.BackfillRate < 0 {
			return cfg, errors.New("--backfill-rate must not be negative")
		}
		if cfg.BackfillCommits < 0 {
			return cfg, errors.New("--backfill-commits must not be negative")
		}
		if _, err := registry.CheckAPI(cfg.API); err != nil {
			return cfg, err
		}
		if !cfg.NoUpdate && cfg.UpdateInterval < time.Minute {
			return cfg, errors.New("--update-interval must be at least 1m")
		}
		if cfg.TokenFile == "" {
			return cfg, errors.New("no token file: pass --token-file or set $FLEETD_TOKEN_FILE")
		}
		if cfg.Pprof != "" {
			if err := checkPprofAddr(cfg.Pprof); err != nil {
				return cfg, err
			}
		}
	}
	return cfg, nil
}

// defaultUpdateIntervalFromEnv is $FLEETD_UPDATE_INTERVAL when it parses, else 15m.
func defaultUpdateIntervalFromEnv() time.Duration {
	if d, err := time.ParseDuration(os.Getenv("FLEETD_UPDATE_INTERVAL")); err == nil {
		return d
	}
	return defaultUpdateInterval
}

// serviceVersion is version, else "dev+<12 hex of the commit>", else "dev".
func serviceVersion() string {
	if version != "" {
		return version
	}
	if info, ok := debug.ReadBuildInfo(); ok {
		for _, s := range info.Settings {
			if s.Key == "vcs.revision" && len(s.Value) >= 12 {
				return "dev+" + s.Value[:12]
			}
		}
	}
	return "dev"
}

func readMachine() (discover.Machine, error) {
	return discover.ReadMachine(discover.MachineOptions{
		MachineIDFile: "/etc/machine-id",
		OSReleaseFile: "/etc/os-release",
		Version:       serviceVersion(),
	})
}

func scanOptions(cfg config) discover.Options {
	tmp := cfg.TmpRoot
	if tmp == "" {
		tmp = discover.DefaultTmpRoot()
	}
	return discover.Options{ConfigDirs: cfg.ConfigDirs, ProcRoot: "/proc", GitTimeout: gitTimeout, TmpRoot: tmp}
}

// dryRun is what `fleetd scan` prints.
type dryRun struct {
	Machine  machineOut   `json:"machine"`
	Sessions []sessionOut `json:"sessions"`
}

type machineOut struct {
	ID string `json:"id"`
	discover.Machine
}

type sessionOut struct {
	SessionID string `json:"session_id"`
	discover.Row
}

// writeScan prints the machine and rows as JSON.
func writeScan(w io.Writer, m discover.Machine, rows []discover.Row) error {
	out := dryRun{Machine: machineOut{ID: m.ID, Machine: m}, Sessions: []sessionOut{}}
	for _, r := range rows {
		out.Sessions = append(out.Sessions, sessionOut{SessionID: r.SessionID, Row: r})
	}
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	enc.SetEscapeHTML(false)
	return enc.Encode(out)
}

// reexecPath is set by run when a new release is in place: main execs it once run's
// loops and telemetry have stopped (#8588).
var reexecPath string

func main() {
	code := realMain(os.Args[1:], os.Stdout, os.Stderr)
	if reexecPath != "" {
		// Same pid, args and environment, so systemd keeps the service.
		err := syscall.Exec(reexecPath, os.Args, os.Environ())
		fmt.Fprintf(os.Stderr, "fleetd: re-exec of the new release failed: %v\n", err)
		os.Exit(1)
	}
	os.Exit(code)
}

func realMain(args []string, stdout, stderr io.Writer) int {
	cfg, err := parse(args, stderr)
	if errors.Is(err, flag.ErrHelp) {
		return 0
	}
	if err != nil {
		fmt.Fprintf(stderr, "fleetd: %v\n\n%s", err, usage)
		return 2
	}
	switch cfg.Command {
	case "version":
		fmt.Fprintln(stdout, serviceVersion())
		return 0
	case "scan":
		m, err := readMachine()
		if err != nil {
			fmt.Fprintf(stderr, "fleetd: reading the machine's id: %v\n", err)
			return 1
		}
		found := discover.NewScanner(scanOptions(cfg)).Scan(context.Background())
		if err := writeScan(stdout, m, found.Rows); err != nil {
			fmt.Fprintf(stderr, "fleetd: %v\n", err)
			return 1
		}
		return 0
	case "archive", "unarchive":
		return archive(cfg, stdout, stderr)
	case "shell":
		return recordShell(cfg, stderr)
	}
	return run(cfg, stderr)
}

func run(cfg config, stderr io.Writer) int {
	m, err := readMachine()
	if err != nil {
		fmt.Fprintf(stderr, "fleetd: reading the machine's id: %v\n", err)
		return 1
	}
	tel, stopTelemetry := startTelemetry(cfg.Telemetry, stderr)
	defer stopTelemetry(5 * time.Second)
	if cfg.Pprof != "" {
		bound, stopPprof, err := startPprof(cfg.Pprof)
		if err != nil {
			slog.Error("fleetd: " + err.Error())
			return 1
		}
		// run returns before main re-execs a new release, so the new binary can bind the port.
		defer stopPprof()
		slog.Info("fleetd: pprof listening", "addr", bound)
	}
	u, _ := url.Parse(cfg.API)
	client, err := registry.New(cfg.API, cfg.TokenFile, registry.WrapTransport(tel.transport(u.Hostname())))
	if err != nil {
		slog.Error("fleetd: " + err.Error())
		return 1
	}
	var dirs []string
	for _, d := range cfg.ConfigDirs {
		dirs = append(dirs, filepath.Join(d, "sessions"))
	}
	w, err := watch.New(dirs)
	if err != nil {
		// Without inotify the interval still scans.
		slog.Warn("fleetd: watching for changes failed; scanning on the interval only", "err", err)
	}
	var changes <-chan struct{}
	if w != nil {
		defer w.Close()
		changes = w.Changes()
	}
	sigCtx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	// ctx also ends when a new release is in place, so the loops stop before the re-exec.
	ctx, cancel := context.WithCancel(sigCtx)
	defer cancel()
	var updating sync.WaitGroup
	if up := newUpdater(cfg); up != nil {
		updating.Add(1)
		go func() {
			defer updating.Done()
			if up.Loop(ctx, cfg.UpdateInterval) {
				reexecPath = up.Exe
				cancel()
			}
		}()
	}
	var settings *settingsRead
	rep := report.New(client, m, cfg.Refresh)
	rep.Address = func(ctx context.Context) string { return discover.OutboundAddress(ctx, serverOf(cfg.API)) }
	rep.Keep(filepath.Join(cfg.StateDir, "sessions-known.json"))
	scanner := discover.NewScanner(scanOptions(cfg))
	// A session's files wait until core took its row (rep.Sent), so the first backfill sends
	// no begin that core answers 404 unknown-session.
	queue := filepath.Join(cfg.StateDir, "uploads-queue.db")
	if cfg.NoUpload {
		queue = "" // nothing would take a file off it
	}
	up := upload.New(client, m.ID, upload.Options{Rate: cfg.BackfillRate, CommitsPerMinute: cfg.BackfillCommits,
		DoneFile:  filepath.Join(cfg.StateDir, "uploads-done.json"),
		QueueFile: queue, CopyRoot: scanOptions(cfg).TmpRoot,
		// The start read is the rotator's too; the uploader asks again while uploads are off.
		Settings: firstThen(func(ctx context.Context) (registry.Settings, error) { return settings.wait(ctx) }, client.Settings),
		Known:    rep.Sent, Rescan: scanner.FullNext,
		Wrote: tel.uploaded, Stands: tel.uploadsStand})
	// The rotator runs beside the scan, so a rotation that waits on Claude Code's locks never
	// holds up the registry. It gets each scan's rows, the newest only.
	rows := make(chan []discover.Row, 1)
	// The live sessions of the last scan, which a person's tmux send finds its session in (#9413).
	// scanned has the ended ones too, which a restart opens again (#11598).
	var liveRows, scanned atomic.Pointer[[]discover.Row]
	opts := rotator.Options{Core: &rotator.HTTPCore{Client: client, MachineID: m.ID},
		ConfigDirs: cfg.ConfigDirs, StateDir: cfg.StateDir, Home: homeDir(), NoRotate: cfg.NoRotate,
		Hostname: m.Hostname, Profiles: &rotator.HTTPProfiles{}}
	rowsOf := func(kept *atomic.Pointer[[]discover.Row]) func() []discover.Row {
		return func() []discover.Row {
			if p := kept.Load(); p != nil {
				return *p
			}
			return nil
		}
	}
	live := rowsOf(&liveRows)
	opts.RemoteControl, opts.Commands = tmuxHooks(cfg, client, m.ID, live, rowsOf(&scanned))
	if len(cfg.ConfigDirs) > 0 {
		opts.RemoteFolders = remotecontrol.New(remotecontrol.Options{Core: &remotecontrol.HTTPCore{Client: client, MachineID: m.ID},
			Tmux: tmux.Exec{}, Home: homeDir(), ConfigDir: cfg.ConfigDirs[0], Off: cfg.NoTmux,
			StateFile: filepath.Join(cfg.StateDir, "remote-control.json")}).Step
	}
	reopen := afterboot.New(afterboot.Options{Tmux: tmux.Exec{}, Home: homeDir(), Off: cfg.NoTmux,
		StateFile: filepath.Join(cfg.StateDir, "sessions-running.json")})
	opts.Reopen = reopen.Step
	// The live terminals (#11247) start after the first scan, so their sweep of the viewer
	// sessions a crash left behind sees every tmux server a live session runs on.
	firstScan := make(chan struct{})
	var firstScanOnce sync.Once
	var terminals sync.WaitGroup
	terminals.Add(1)
	go func() {
		defer terminals.Done()
		select {
		case <-ctx.Done():
			return
		case <-firstScan:
		}
		terminal.Run(ctx, terminal.Options{Dial: client.Dial, MachineID: m.ID, Tmux: tmux.Exec{}, Rows: live, Off: cfg.NoTmux,
			Home: homeDir(), ShellCommand: shellCommand(cfg)})
	}()
	var rotating sync.WaitGroup
	var rot *rotator.Rotator
	rot, settings = startRotator(ctx, opts, client.Settings, rows, cfg.Interval, &rotating)
	// The uploads run beside the scans, so a long backfill never holds the registry back; each pass
	// takes the newest scan's files. While core's setting is not known to be on, the uploader only
	// queues them; the scans and the registry rows run either way.
	scans := make(chan discover.Result, 1)
	uploads := make(chan struct{})
	go func() {
		defer close(uploads)
		if cfg.NoUpload {
			slog.Info("fleetd: uploads are off: --no-upload")
			return
		}
		defer up.Close()
		up.Run(ctx, scans)
	}()
	slog.Info("fleetd: started", "config_dirs", len(cfg.ConfigDirs), "version", m.ServiceVersion)
	first := true
	scan := func() {
		if w != nil {
			w.Ensure()
		}
		tel.scan(ctx, func(ctx context.Context) (report.Result, error) {
			found := scanner.Scan(ctx)
			if first {
				first = false
				rep.NewestFirst(lastWrites(found.Files))
			}
			// Before the report, which can take minutes after a restart: a person's command must not
			// wait for it, or fail on rows from before.
			live := []discover.Row{}
			for _, r := range found.Rows {
				if r.Live {
					live = append(live, r)
				}
			}
			liveRows.Store(&live)
			scanned.Store(&found.Rows)
			reopen.Seen(live)
			err := rep.Report(ctx, found.Rows)
			latest(scans, found)
			firstScanOnce.Do(func() { close(firstScan) })
			if rot != nil {
				// The rotator tails live transcripts only. The only sender: drop the rows
				// not taken yet, then send these.
				select {
				case <-rows:
				default:
				}
				rows <- live
			}
			return rep.Last, err
		})
	}
	// After a restart core gets every ended session's row again, thousands on some machines.
	// They go between the scans, so a scan's news waits for backlogTurn of them at most.
	backlog := func(due func() bool) {
		if rep.Waiting() {
			tel.backlog(ctx, func(ctx context.Context) (int, int) { return rep.Backlog(ctx, due) })
		}
	}
	loop(ctx, cfg.Interval, changes, scan, backlog)
	cancel()
	rep.Save()
	rotating.Wait()
	terminals.Wait()
	updating.Wait()
	<-uploads
	slog.Info("fleetd: stopped")
	return 0
}

// tmuxCommandsOff is startRotator's log line when the rotator is off: the tmux command queue
// runs only from the rotator's watch of the rescans (#9413).
const tmuxCommandsOff = "fleetd: tmux commands and Remote Control servers are off because the rotator is off: every spawn and send on this machine waits until core marks it expired, no folder gets a server, and no session opens again after a reboot"

// startRotator makes the rotator, starts the read of core's settings, and starts the rotator's
// loop on rows and its watch of the machine's rescans (#9297), which end with ctx. It does not wait for the read, so a core that does not
// answer never holds up the rotator (#8612, #9063): its login capture stays off until the read
// or a rescan ends. A rescan's answer is newer, so the read's answer is not used after one
// (#9372). rot is nil when the rotator's state does not read; the read starts either way.
func startRotator(ctx context.Context, o rotator.Options, read func(context.Context) (registry.Settings, error),
	rows <-chan []discover.Row, interval time.Duration, rotating *sync.WaitGroup) (*rotator.Rotator, *settingsRead) {
	rot, err := rotator.New(o)
	if err != nil {
		slog.Error("fleetd: the rotator is off: reading its state failed", "err", err)
		rot = nil
		if o.Commands != nil {
			slog.Warn(tmuxCommandsOff)
		}
	}
	settings := readSettings(ctx, read, func(on bool) {
		if rot != nil && !rot.SetCaptureLogins(on) {
			slog.Info("fleetd: a rescan read core's settings before the start read ended; fleetd keeps the rescan's login capture")
		}
	})
	if rot != nil {
		// #9413: whether a rotation types /remote-control, from the same start read.
		go func() {
			s, err := settings.wait(ctx)
			if err == nil {
				rot.SetRemoteControl(s.RemoteControlAfterRotation, false)
			}
		}()
	}
	if rot != nil {
		if o.NoRotate {
			slog.Info("fleetd: rotation is off (--no-rotate); credential events are still sent")
		}
		rotating.Add(1)
		go func() {
			defer rotating.Done()
			rot.Run(ctx, rows, interval)
		}()
		// A rescan a person asks for on the Fleet page (#9297) reads core's settings again.
		if core, ok := o.Core.(rotator.RescanCore); ok {
			rotating.Add(1)
			go func() {
				defer rotating.Done()
				rot.WatchRescans(ctx, core, func(ctx context.Context) (bool, error) {
					s, err := read(ctx)
					if err == nil {
						rot.SetRemoteControl(s.RemoteControlAfterRotation, true)
					}
					return s.CaptureLogins, err
				}, interval)
			}()
		}
	}
	return rot, settings
}

// tmuxHooks are the rotator's tmux hooks (#9413): the /remote-control a rotation types (nil with
// --no-tmux), and the run of a person's tmux commands, which --no-tmux fails with reason tmux-off.
// The live terminals are terminal.Run's, which --no-tmux refuses with the same reason.
func tmuxHooks(cfg config, client *registry.Client, machine string, rows, ended func() []discover.Row) (
	func(context.Context, discover.Row) string, func(context.Context, int64)) {
	var control func(context.Context, discover.Row) string
	if cfg.NoTmux {
		slog.Info("fleetd: tmux is off (--no-tmux): no /remote-control after a rotation, and every spawn, send, adopt, restart, copy and live terminal fails")
	} else {
		control = func(ctx context.Context, row discover.Row) string {
			return tmux.RemoteControl(ctx, tmux.Exec{}, "/proc", row.TerminalPID("/proc"))
		}
	}
	configDir := ""
	if len(cfg.ConfigDirs) > 0 {
		configDir = cfg.ConfigDirs[0]
	}
	runner := tmuxcmd.New(tmuxcmd.Options{Core: &tmuxcmd.HTTPCore{Client: client, MachineID: machine},
		Tmux: tmux.Exec{}, Home: homeDir(), ConfigDir: configDir, Off: cfg.NoTmux, Rows: rows, Ended: ended})
	return control, runner.Run
}

// settingsRead is core's fleet settings, read once in the background.
type settingsRead struct {
	done chan struct{}
	s    registry.Settings
	err  error
}

// readSettings starts the read of core's fleet settings (upload.ReadSettings) and returns at
// once. When the read ends, it logs what it read and calls capture with that. Capture is on only
// when the read succeeds and core's setting fleet_capture_logins is on.
func readSettings(ctx context.Context, read func(context.Context) (registry.Settings, error),
	capture func(bool)) *settingsRead {
	r := &settingsRead{done: make(chan struct{})}
	go func() {
		r.s, r.err = upload.ReadSettings(ctx, read, nil)
		close(r.done)
		on := r.err == nil && r.s.CaptureLogins
		if on {
			slog.Info("fleetd: the start read of core's settings ended: fleet_capture_logins is on")
		} else {
			slog.Info("fleetd: the start read of core's settings ended: fleet_capture_logins is off or did not read")
		}
		capture(on)
	}()
	return r
}

// wait answers the read's result when it ends, or ctx's error first.
func (r *settingsRead) wait(ctx context.Context) (registry.Settings, error) {
	select {
	case <-r.done:
		return r.s, r.err
	case <-ctx.Done():
		return registry.Settings{}, ctx.Err()
	}
}

// firstThen is a read that calls first once, and then again each time after.
func firstThen[T any](first, again func(context.Context) (T, error)) func(context.Context) (T, error) {
	read := first
	return func(ctx context.Context) (T, error) {
		now := read
		read = again
		return now(ctx)
	}
}

// latest puts v in ch, a channel of one, in place of a value not taken yet.
func latest[T any](ch chan T, v T) {
	for {
		select {
		case ch <- v:
			return
		default:
		}
		select {
		case <-ch:
		default:
		}
	}
}

// lastWrites is when each session's transcript was last written.
func lastWrites(files []discover.File) map[string]time.Time {
	out := map[string]time.Time{}
	for _, f := range files {
		if f.Path == "transcript.jsonl" {
			out[f.SessionID] = f.ModTime
		}
	}
	return out
}

// loop calls scan at once, then every interval and shortly after each change, until ctx
// ends. After each scan it calls idle, which works until due says that the next scan is: the
// interval ended, or a change came and idle has had backlogTurn, so that a machine that never
// rests still gets its idle work done.
func loop(ctx context.Context, interval time.Duration, changes <-chan struct{}, scan func(),
	idle func(due func() bool)) {
	tick := time.NewTicker(interval)
	defer tick.Stop()
	run := func() {
		began := time.Now()
		scan()
		scanned := time.Now()
		idle(func() bool {
			return time.Since(scanned) >= backlogTurn && (len(changes) > 0 || time.Since(began) >= interval)
		})
	}
	run()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		case <-changes:
			select {
			case <-ctx.Done():
				return
			case <-time.After(settle):
			}
			// Drain what came while settling, and restart the interval.
			select {
			case <-changes:
			default:
			}
			tick.Reset(interval)
		}
		run()
	}
}

// updaterRun is an update.Updater and the path it replaces.
type updaterRun struct {
	*update.Updater
	Exe string
}

// newUpdater is run's auto-updater, or nil when it is off (#8588).
func newUpdater(cfg config) *updaterRun {
	if cfg.NoUpdate {
		slog.Info("fleetd: auto-update is off (--no-update)")
		return nil
	}
	exe, err := os.Executable()
	if err == nil {
		// The real file, read before any swap: after one, /proc/self/exe names the .old.
		exe, err = filepath.EvalSymlinks(exe)
	}
	if err != nil {
		slog.Warn("fleetd: auto-update is off: cannot find this binary", "err", err)
		return nil
	}
	up, err := update.New(update.Config{Current: version, Exe: exe, GOOS: runtime.GOOS, GOARCH: runtime.GOARCH})
	if err != nil {
		slog.Info("fleetd: auto-update is off", "err", err)
		return nil
	}
	return &updaterRun{Updater: up, Exe: exe}
}

// serverOf is the host and port of api, a URL.
func serverOf(api string) string {
	u, err := url.Parse(api)
	if err != nil || u.Hostname() == "" {
		return ""
	}
	port := u.Port()
	if port == "" {
		port = map[string]string{"http": "80"}[u.Scheme]
	}
	if port == "" {
		port = "443"
	}
	return net.JoinHostPort(u.Hostname(), port)
}
