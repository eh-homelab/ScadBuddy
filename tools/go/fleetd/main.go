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
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"runtime/debug"
	"strings"
	"syscall"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/registry"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/report"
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
	gitTimeout      = 5 * time.Second
	// settle lets a burst of file changes end before the scan they start.
	settle = 250 * time.Millisecond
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
	// TmpRoot is /tmp/claude-<uid>, the sessions' scratchpads and task outputs.
	TmpRoot   string
	Telemetry telemetryConfig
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

func defaultAPI() string {
	if v := os.Getenv("FLEETD_API"); v != "" {
		return v
	}
	return DefaultAPI
}

const usage = `fleetd keeps ScadBuddy's fleet session registry up to date for this machine.

  fleetd run  [--api <url>] [--token-file <file>] [--config-dir <dir>]... [--interval 10s] [--refresh 5m] [--backfill-rate <bytes/s>] [--tmp-root <dir>] [--otel-endpoint <url>] [--no-telemetry]
  fleetd scan [--config-dir <dir>]...
  fleetd version

run sends the machine and its live sessions every --interval and on each change in
<config dir>/sessions: only the rows that changed, and all of them every --refresh. It
also sends each ended session found under <config dir>/projects once, and uploads every
session's transcripts and files (uploads, pastes, scratchpad and task outputs, never
file-history) to ScadBuddy's blob store, where they are kept in plain text: the live
sessions' first, then the rest at --backfill-rate.
scan prints what run would send, as JSON, and sends nothing.
`

func newFlagSet(cmd string, cfg *config, dirs *stringList) *flag.FlagSet {
	set := flag.NewFlagSet("fleetd "+cmd, flag.ContinueOnError)
	set.Var(dirs, "config-dir", "a Claude Code config dir to watch; repeat for more (default $CLAUDE_CONFIG_DIR, else ~/.claude)")
	if cmd == "run" {
		set.StringVar(&cfg.API, "api", defaultAPI(), "ScadBuddy's API root, like https://host/api/v1 (default $FLEETD_API, else "+DefaultAPI+")")
		set.StringVar(&cfg.TokenFile, "token-file", os.Getenv("FLEETD_TOKEN_FILE"), "a file holding a personal access token of scope fleet from ScadBuddy's Settings → Access tokens, read again for each request (default $FLEETD_TOKEN_FILE)")
		set.DurationVar(&cfg.Interval, "interval", defaultInterval, "how often to scan")
		set.DurationVar(&cfg.Refresh, "refresh", defaultRefresh, "how often to send every row again, changed or not")
		set.Int64Var(&cfg.BackfillRate, "backfill-rate", upload.DefaultRate, "bytes a second for uploading ended sessions' files; 0 is no cap (live sessions are never capped)")
		set.StringVar(&cfg.TmpRoot, "tmp-root", discover.DefaultTmpRoot(), "Claude Code's temporary dir, which holds each session's scratchpad and task outputs")
		set.StringVar(&cfg.Telemetry.Endpoint, "otel-endpoint", "", "OTLP/HTTP collector base URL for traces, metrics and logs (default $OTEL_EXPORTER_OTLP_ENDPOINT, else "+telemetryDefaultEndpoint+")")
		set.BoolVar(&cfg.Telemetry.Disabled, "no-telemetry", false, "send no traces, metrics or logs")
	}
	return set
}

func parse(args []string, stderr io.Writer) (config, error) {
	var cfg config
	if len(args) == 0 {
		return cfg, errors.New("no command: run, scan or version")
	}
	cfg.Command = args[0]
	switch cfg.Command {
	case "-h", "-help", "--help", "help":
		fmt.Fprint(stderr, usage)
		return cfg, flag.ErrHelp
	case "version":
		return cfg, nil
	case "run", "scan":
	default:
		return cfg, fmt.Errorf("unknown command %q: run, scan or version", cfg.Command)
	}
	var dirs stringList
	set := newFlagSet(cfg.Command, &cfg, &dirs)
	set.SetOutput(stderr)
	if err := set.Parse(args[1:]); err != nil {
		return cfg, err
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
		if _, err := registry.CheckAPI(cfg.API); err != nil {
			return cfg, err
		}
		if cfg.TokenFile == "" {
			return cfg, errors.New("no token file: pass --token-file or set $FLEETD_TOKEN_FILE")
		}
	}
	return cfg, nil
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

func main() { os.Exit(realMain(os.Args[1:], os.Stdout, os.Stderr)) }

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
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	rep := report.New(client, m, cfg.Refresh)
	scanner := discover.NewScanner(scanOptions(cfg))
	up := upload.New(client, m.ID, upload.Options{Rate: cfg.BackfillRate})
	// The uploads run beside the scans, so a long backfill never holds the registry back;
	// each pass takes the newest scan's files.
	files := make(chan []discover.File, 1)
	uploads := make(chan struct{})
	go func() {
		defer close(uploads)
		uploadLoop(ctx, files, up)
	}()
	slog.Info("fleetd: started", "config_dirs", len(cfg.ConfigDirs), "version", m.ServiceVersion)
	scan := func() {
		if w != nil {
			w.Ensure()
		}
		tel.scan(ctx, func(ctx context.Context) (report.Result, error) {
			found := scanner.Scan(ctx)
			err := rep.Report(ctx, found.Rows)
			latest(files, found.Files)
			return rep.Last, err
		})
	}
	loop(ctx, cfg.Interval, changes, scan)
	<-uploads
	slog.Info("fleetd: stopped")
	return 0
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

// uploadLoop runs an upload pass over each newest list of files, until ctx ends. A failed
// pass is tried again with the next list, after a pause that grows while passes fail.
func uploadLoop(ctx context.Context, files <-chan []discover.File, up *upload.Uploader) {
	pause := time.Duration(0)
	for {
		select {
		case <-ctx.Done():
			return
		case list := <-files:
			if err := up.Pass(ctx, list); err != nil && ctx.Err() == nil {
				pause = min(max(2*pause, 5*time.Second), 5*time.Minute)
				slog.Warn("fleetd: an upload pass failed; trying again", "after", pause, "err", err)
				select {
				case <-ctx.Done():
					return
				case <-time.After(pause):
				}
				continue
			}
			pause = 0
		}
	}
}

// loop calls scan at once, then every interval and shortly after each change, until ctx
// ends.
func loop(ctx context.Context, interval time.Duration, changes <-chan struct{}, scan func()) {
	tick := time.NewTicker(interval)
	defer tick.Stop()
	scan()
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
		scan()
	}
}
