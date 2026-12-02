// Command bambuddy-fs mounts Bambuddy's print library, through ScadBuddy's API, as a
// FUSE filesystem (#2686).
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"log/slog"
	"math"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"text/tabwriter"
	"time"

	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"

	"github.com/eh-homelab/ScadBuddy/tools/go/bambuddy-fs/internal/api"
	"github.com/eh-homelab/ScadBuddy/tools/go/bambuddy-fs/internal/fsys"
	"github.com/eh-homelab/ScadBuddy/tools/go/bambuddy-fs/internal/telemetry"
)

type config struct {
	// Command is "mount", "umount", "status" or "unsent".
	Command      string
	API          string
	ReadOnly     bool
	WriteBack    bool
	All          bool
	AllowOther   bool
	NoAllowOther bool
	Background   bool
	TTL          time.Duration
	CacheDir     string
	CacheMax     byteSize
	StateDir     string
	Mountpoint   string
	Telemetry    telemetry.Config
	// TokenFile holds a personal access token (ScadBuddy Settings › Access & security › Tokens), or "".
	TokenFile string
}

// DefaultAPI is the deployed ScadBuddy's API root, the default of --api.
const DefaultAPI = "https://scadbuddy.internal.nullreference.io/api/v1"

const usageText = `Usage: bambuddy-fs mount [flags] [<mountpoint>]
       bambuddy-fs umount [--state-dir <dir>] [<mountpoint>]
       bambuddy-fs status [--state-dir <dir>] [<mountpoint>]
       bambuddy-fs unsent [--state-dir <dir>]
       bambuddy-fs allow-other

mount mounts Bambuddy's print library, through ScadBuddy's API, as a filesystem, at
<mountpoint> (default $BAMBUDDY_FS_DIR, else ~/bambuddy). It stays in the foreground
unless --background.
umount unmounts it and stops its process.
status says whether it is mounted and its process running.
unsent lists the writes not yet sent (those whose upload failed and, with --write-back,
every write until the retrier sends it), kept to be sent, and exits.
allow-other turns on user_allow_other in /etc/fuse.conf (through sudo), so mounts let
other users and Windows Explorer (\\wsl$) see them.

Flags:
`

func newFlagSet(cfg *config) *flag.FlagSet {
	set := flag.NewFlagSet("mount", flag.ContinueOnError)
	set.SetOutput(io.Discard)
	set.StringVar(&cfg.API, "api", defaultAPI(), "ScadBuddy's API root, like http://host/api/v1 (default $BAMBUDDY_FS_API, else the deployed ScadBuddy)")
	set.StringVar(&cfg.TokenFile, "token-file", os.Getenv("BAMBUDDY_FS_TOKEN_FILE"), "a file holding a personal access token from ScadBuddy's Settings › Access & security › Tokens, sent on every call (default $BAMBUDDY_FS_TOKEN_FILE; none when unset)")
	set.BoolVar(&cfg.ReadOnly, "ro", false, "refuse every write with EROFS")
	set.BoolVar(&cfg.WriteBack, "write-back", false, "close returns once a write is queued under --state-dir, and the retrier uploads it; close no longer reports a failed upload")
	set.BoolVar(&cfg.All, "all", false, "list every file, not only unsliced 3MFs")
	set.BoolVar(&cfg.AllowOther, "allow-other", false, "fail unless other users and processes may see the mount (FUSE allow_other; on by default whenever "+fuseConf+" has user_allow_other)")
	set.BoolVar(&cfg.NoAllowOther, "no-allow-other", false, "only the mounting user sees the mount")
	set.BoolVar(&cfg.Background, "background", false, "run detached, output appended to <state-dir>/mount.log; return once mounted")
	set.DurationVar(&cfg.TTL, "attr-ttl", 5*time.Second, "how long listings and kernel entries and attributes are kept")
	set.StringVar(&cfg.CacheDir, "cache-dir", defaultCacheDir(), "where downloaded contents and files being written are kept")
	cfg.CacheMax = 2 << 30
	set.Var(&cfg.CacheMax, "cache-max", "at most this much downloaded contents is kept, least recently used removed first, like 500M or 2G (0: no bound)")
	stateDirFlag(set, cfg)
	set.StringVar(&cfg.Telemetry.Endpoint, "otel-endpoint", "", "OTLP/HTTP collector base URL for traces, metrics and logs (default $OTEL_EXPORTER_OTLP_ENDPOINT, else "+telemetry.DefaultEndpoint+")")
	set.BoolVar(&cfg.Telemetry.Disabled, "no-telemetry", false, "send no traces, metrics or logs (by default they go to eh-homelab's collector, with the host's name)")
	set.BoolVar(&cfg.Telemetry.Disabled, "no-tracing", false, "the same as --no-telemetry")
	return set
}

func stateDirFlag(set *flag.FlagSet, cfg *config) {
	set.StringVar(&cfg.StateDir, "state-dir", defaultStateDir(), "where writes not yet sent are kept: failed uploads and, with --write-back, every write until it is sent")
}

// byteSize is a flag's size in bytes: a number with an optional binary suffix, K, M,
// G or T, alone or followed by "iB" or "B" (2G = 2GiB = 2GB = 2 << 30).
type byteSize int64

func (b *byteSize) String() string {
	for _, u := range []struct {
		suffix string
		shift  uint
	}{{"T", 40}, {"G", 30}, {"M", 20}, {"K", 10}} {
		if *b != 0 && *b%(1<<u.shift) == 0 {
			return strconv.FormatInt(int64(*b)>>u.shift, 10) + u.suffix
		}
	}
	return strconv.FormatInt(int64(*b), 10)
}

func (b *byteSize) Set(s string) error {
	num := strings.TrimSuffix(strings.TrimSuffix(strings.ToUpper(strings.TrimSpace(s)), "B"), "I")
	shift := 0
	if i := strings.IndexAny(num, "KMGT"); i >= 0 && i == len(num)-1 {
		shift = 10 * (strings.IndexByte("KMGT", num[i]) + 1)
		num = num[:i]
	}
	n, err := strconv.ParseInt(num, 10, 64)
	if err != nil || n < 0 || n > math.MaxInt64>>shift {
		return fmt.Errorf("%q is not a size like 500M or 2G", s)
	}
	*b = byteSize(n << shift)
	return nil
}

// cacheName is the directory under --cache-dir of an API's cache: its host and port,
// as in scadbuddy.lan_8080.
func cacheName(apiURL string) string {
	u, err := url.Parse(apiURL)
	if err != nil || u.Host == "" {
		return "default"
	}
	return strings.NewReplacer(":", "_", "/", "_", "[", "", "]", "").Replace(u.Host)
}

func defaultAPI() string {
	if v := os.Getenv("BAMBUDDY_FS_API"); v != "" {
		return v
	}
	return DefaultAPI
}

func defaultMountpoint() string {
	if v := os.Getenv("BAMBUDDY_FS_DIR"); v != "" {
		return v
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "bambuddy"
	}
	return filepath.Join(home, "bambuddy")
}

// mountpointArg is a command's one optional argument, the mountpoint.
func mountpointArg(fl *flag.FlagSet) (string, error) {
	switch fl.NArg() {
	case 0:
		return defaultMountpoint(), nil
	case 1:
		return fl.Arg(0), nil
	}
	return "", errors.New("at most one mountpoint")
}

func defaultCacheDir() string { return xdgDir("XDG_CACHE_HOME", ".cache") }

// defaultStateDir holds the unsent writes, the only copy of what was written, so it is
// not under the cache directory, which cache cleaners may empty.
func defaultStateDir() string { return xdgDir("XDG_STATE_HOME", filepath.Join(".local", "state")) }

func xdgDir(env, underHome string) string {
	if d := os.Getenv(env); d != "" {
		return filepath.Join(d, "bambuddy-fs")
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return filepath.Join(os.TempDir(), "bambuddy-fs")
	}
	return filepath.Join(home, underHome, "bambuddy-fs")
}

// parse reads the command line, "mount" and its flags. It returns flag.ErrHelp for
// --help, wherever it stands.
func parse(args []string) (config, error) {
	var cfg config
	if len(args) == 0 {
		return cfg, flag.ErrHelp
	}
	switch args[0] {
	case "-h", "-help", "--help":
		return cfg, flag.ErrHelp
	case "mount":
	case "unsent":
		cfg.Command = "unsent"
		fl := flag.NewFlagSet("unsent", flag.ContinueOnError)
		fl.SetOutput(io.Discard)
		stateDirFlag(fl, &cfg)
		if err := fl.Parse(args[1:]); err != nil {
			return cfg, err
		}
		if fl.NArg() != 0 {
			return cfg, errors.New("unsent takes no arguments")
		}
		return cfg, nil
	case "allow-other":
		cfg.Command = "allow-other"
		if len(args) > 1 {
			return cfg, errors.New("allow-other takes no arguments")
		}
		return cfg, nil
	case "umount", "unmount", "status":
		cfg.Command = strings.Replace(args[0], "unmount", "umount", 1)
		fl := flag.NewFlagSet(cfg.Command, flag.ContinueOnError)
		fl.SetOutput(io.Discard)
		stateDirFlag(fl, &cfg)
		if err := fl.Parse(args[1:]); err != nil {
			return cfg, err
		}
		var err error
		cfg.Mountpoint, err = mountpointArg(fl)
		return cfg, err
	default:
		return cfg, fmt.Errorf("unknown command %q", args[0])
	}
	cfg.Command = "mount"
	fl := newFlagSet(&cfg)
	if err := fl.Parse(args[1:]); err != nil {
		return cfg, err
	}
	if cfg.API == "" {
		return cfg, errors.New("--api is empty")
	}
	if cfg.AllowOther && cfg.NoAllowOther {
		return cfg, errors.New("--allow-other and --no-allow-other contradict each other")
	}
	var err error
	cfg.Mountpoint, err = mountpointArg(fl)
	return cfg, err
}

func main() {
	cfg, err := parse(os.Args[1:])
	switch {
	case errors.Is(err, flag.ErrHelp):
		fmt.Print(usageText)
		printDefaults(os.Stdout)
		return
	case err != nil:
		fmt.Fprintf(os.Stderr, "bambuddy-fs: %v\n", err)
		fmt.Fprintln(os.Stderr, "run bambuddy-fs --help for usage")
		os.Exit(2)
	}
	switch cfg.Command {
	case "unsent":
		if err := listUnsent(os.Stdout, cfg.StateDir); err != nil {
			fmt.Fprintf(os.Stderr, "bambuddy-fs: %v\n", err)
			os.Exit(1)
		}
		return
	case "umount":
		os.Exit(umount(cfg, os.Stdout, os.Stderr))
	case "status":
		os.Exit(status(cfg, os.Stdout))
	case "allow-other":
		os.Exit(allowOtherCommand(fuseConf, os.Stdout, os.Stderr))
	}
	if cfg.Background && os.Getenv(detachedEnv) == "" {
		os.Exit(background(cfg, os.Args[1:], os.Stdout, os.Stderr))
	}
	os.Exit(run(cfg))
}

// listUnsent prints the writes queued under stateDir, one per line, then those the
// library refused, which are kept but not sent again.
func listUnsent(w io.Writer, stateDir string) error {
	all, err := fsys.ListUnsent(stateDir)
	if err != nil {
		return err
	}
	if len(all) == 0 {
		_, err := fmt.Fprintf(w, "no unsent writes in %s\n", stateDir)
		return err
	}
	tw := tabwriter.NewWriter(w, 0, 0, 2, ' ', 0)
	fmt.Fprintln(tw, "PATH\tFOLDER\tNAME\tSIZE\tATTEMPTS\tLAST ERROR")
	refused := false
	for _, u := range all {
		if u.Refused && !refused {
			refused = true
			fmt.Fprintln(tw, "\nrefused (kept, not sent again):")
		}
		if u.Err != nil {
			fmt.Fprintf(tw, "%s\t\t\t\t\tunreadable record: %v\n", u.Path, u.Err)
			continue
		}
		fmt.Fprintf(tw, "%s\t%d\t%s\t%d\t%d\t%s\n", u.Path, u.FolderID, u.Name, u.Size, u.Attempts, u.LastError)
	}
	return tw.Flush()
}

func printDefaults(w io.Writer) {
	fl := newFlagSet(&config{})
	fl.SetOutput(w)
	fl.PrintDefaults()
}

// readToken is the token in path, trimmed; "" without a path.
func readToken(path string) (string, error) {
	if path == "" {
		return "", nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return "", fmt.Errorf("reading the token file: %w", err)
	}
	token := strings.TrimSpace(string(data))
	if token == "" {
		return "", fmt.Errorf("the token file %s is empty", path)
	}
	return token, nil
}

func run(cfg config) int {
	token, err := readToken(cfg.TokenFile)
	if err != nil {
		log.Printf("bambuddy-fs: %v", err)
		return 2
	}
	lib, err := api.New(cfg.API, nil, api.WithToken(token))
	if err != nil {
		log.Printf("bambuddy-fs: %v", err)
		return 2
	}
	allow, err := allowOther(cfg, fuseConf)
	if err != nil {
		log.Printf("bambuddy-fs: %v", err)
		return 2
	}
	if !allow && !cfg.NoAllowOther {
		log.Printf("bambuddy-fs: only you see the mount; bambuddy-fs allow-other turns on user_allow_other in %s, so Windows (\\\\wsl$) and other users see it", fuseConf)
	}
	if err := os.MkdirAll(cfg.Mountpoint, 0o755); err != nil {
		log.Printf("bambuddy-fs: %v", err)
		return 1
	}
	// Contents are cached by file ID, which another ScadBuddy numbers differently, so
	// each API has its own cache under --cache-dir.
	cacheDir := filepath.Join(cfg.CacheDir, cacheName(cfg.API))
	for _, d := range []string{cacheDir, cfg.StateDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			log.Printf("bambuddy-fs: %v", err)
			return 1
		}
	}
	// The state directory's queue is sent, and a cache filled, by one mount only.
	stateLock, err := fsys.LockState(cfg.StateDir)
	if err != nil {
		log.Printf("bambuddy-fs: %v", err)
		return 1
	}
	defer stateLock.Close()
	// umount and status find the mount's process by this file.
	removePid, err := writePid(cfg.StateDir)
	if err != nil {
		log.Printf("bambuddy-fs: %v", err)
		return 1
	}
	defer removePid()
	cacheLock, err := fsys.LockCache(cacheDir)
	if err != nil {
		log.Printf("bambuddy-fs: %v", err)
		return 1
	}
	defer cacheLock.Close()
	stopTelemetry, err := telemetry.Start(cfg.Telemetry)
	if err != nil {
		log.Printf("bambuddy-fs: telemetry: %v", err)
		return 1
	}
	// Flushes once the mount is gone and before the lock is released: within 5 s, or
	// 1 s if the mount failed, when there is little to send and the user waits.
	flush := 5 * time.Second
	defer func() { stopTelemetry(flush) }()
	root := fsys.NewRoot(lib, fsys.Options{All: cfg.All, ReadOnly: cfg.ReadOnly, WriteBack: cfg.WriteBack, TTL: cfg.TTL, CacheDir: cacheDir, CacheMax: int64(cfg.CacheMax), StateDir: cfg.StateDir})
	ttl := cfg.TTL
	server, err := fs.Mount(cfg.Mountpoint, root, &fs.Options{
		EntryTimeout: &ttl,
		AttrTimeout:  &ttl,
		MountOptions: fuse.MountOptions{FsName: "bambuddy", Name: "bambuddy-fs", AllowOther: allow},
	})
	if err != nil {
		slog.Error("bambuddy-fs: the mount failed", "path", cfg.Mountpoint, "err", err)
		flush = time.Second
		return 1
	}

	// The retrier sends the unsent writes, read-only mount or not, and stops before
	// the unmount; their records keep them for the next mount.
	retryCtx, cancelRetry := context.WithCancel(context.Background())
	retried := make(chan struct{})
	go func() {
		fsys.RetryUnsent(retryCtx, root)
		close(retried)
	}()
	stopRetry := func() {
		cancelRetry()
		<-retried
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	exited := make(chan struct{})
	go func() {
		server.Wait()
		close(exited)
	}()
	select {
	case <-ctx.Done():
	case <-exited:
		// Unmounted from outside, with fusermount -u.
		stopRetry()
		return 0
	}
	stopRetry()
	if err := server.Unmount(); err != nil {
		slog.Error("bambuddy-fs: the unmount failed; is it busy? Close what uses it, then fusermount3 -u", "path", cfg.Mountpoint, "err", err)
		return 1
	}
	<-exited
	return 0
}
