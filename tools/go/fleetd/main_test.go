package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"log"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/registry"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/rotator"
)

func TestParse(t *testing.T) {
	t.Setenv("FLEETD_API", "")
	t.Setenv("FLEETD_TOKEN_FILE", "")
	t.Setenv("CLAUDE_CONFIG_DIR", "/fake/claude")
	var stderr bytes.Buffer

	cfg, err := parse([]string{"scan"}, &stderr)
	if err != nil || len(cfg.ConfigDirs) != 1 || cfg.ConfigDirs[0] != "/fake/claude" {
		t.Fatalf("scan default: %+v %v", cfg, err)
	}
	cfg, err = parse([]string{"scan", "--config-dir", "/a", "--config-dir", "/b"}, &stderr)
	if err != nil || strings.Join(cfg.ConfigDirs, ",") != "/a,/b" {
		t.Fatalf("repeated: %+v %v", cfg, err)
	}
	if _, err := parse([]string{"run"}, &stderr); err == nil || !strings.Contains(err.Error(), "token file") {
		t.Fatalf("run without a token file: %v", err)
	}
	if _, err := parse([]string{"run", "--token-file", "/t", "--api", "http://scadbuddy.example.com/api/v1"}, &stderr); err == nil {
		t.Fatal("http to a remote host was accepted")
	}
	cfg, err = parse([]string{"run", "--token-file", "/t"}, &stderr)
	if err != nil || cfg.API != DefaultAPI || cfg.Interval != 10*time.Second || cfg.Refresh != 5*time.Minute {
		t.Fatalf("run defaults: %+v %v", cfg, err)
	}
	if cfg.BackfillRate != 1<<20 || cfg.BackfillCommits != 12 || cfg.TmpRoot == "" {
		t.Fatalf("upload defaults: %+v", cfg)
	}
	if cfg, err = parse([]string{"run", "--token-file", "/t", "--backfill-commits", "0"}, &stderr); err != nil || cfg.BackfillCommits != 0 {
		t.Fatalf("no commit cap: %+v %v", cfg, err)
	}
	if _, err := parse([]string{"run", "--token-file", "/t", "--backfill-commits", "-1"}, &stderr); err == nil {
		t.Fatal("a negative commit cap was accepted")
	}
	if cfg, err = parse([]string{"run", "--token-file", "/t", "--backfill-rate", "0"}, &stderr); err != nil || cfg.BackfillRate != 0 {
		t.Fatalf("no cap: %+v %v", cfg, err)
	}
	if _, err := parse([]string{"run", "--token-file", "/t", "--backfill-rate", "-1"}, &stderr); err == nil {
		t.Fatal("a negative rate was accepted")
	}
	t.Setenv("FLEETD_API", "http://localhost:8000/api/v1")
	t.Setenv("FLEETD_TOKEN_FILE", "/env/token")
	cfg, err = parse([]string{"run"}, &stderr)
	if err != nil || cfg.API != "http://localhost:8000/api/v1" || cfg.TokenFile != "/env/token" {
		t.Fatalf("env defaults: %+v %v", cfg, err)
	}
	if _, err := parse([]string{"--help"}, &stderr); err != flag.ErrHelp {
		t.Fatalf("--help: %v", err)
	}
	if _, err := parse([]string{"mount"}, &stderr); err == nil {
		t.Fatal("an unknown command was accepted")
	}
}

func TestParseArchive(t *testing.T) {
	t.Setenv("FLEETD_API", "")
	t.Setenv("FLEETD_TOKEN_FILE", "")
	const one, two = "aaaaaaaa-1111-4111-8111-111111111111", "bbbbbbbb-2222-4222-8222-222222222222"
	var stderr bytes.Buffer
	for _, command := range []string{"archive", "unarchive"} {
		cfg, err := parse([]string{command, "--token-file", "/t", one, two}, &stderr)
		if err != nil || cfg.API != DefaultAPI || cfg.TokenFile != "/t" || strings.Join(cfg.Sessions, ",") != one+","+two {
			t.Fatalf("%s: %+v %v", command, cfg, err)
		}
		for want, args := range map[string][]string{
			"needs a session id":  {command, "--token-file", "/t"},
			"is not a session id": {command, "--token-file", "/t", one, "session_011nd4jzEB5aTP4fmz9bYLnt"},
			"token file":          {command, one},
			"must be https":       {command, "--token-file", "/t", "--api", "http://scadbuddy.example.com/api/v1", one},
			"not defined":         {command, "--token-file", "/t", "--no-rotate", one},
		} {
			if _, err := parse(args, &stderr); err == nil || !strings.Contains(err.Error(), want) {
				t.Errorf("%v: got %v, want %q", args, err, want)
			}
		}
	}
}

func TestParseArchiveWait(t *testing.T) {
	const id = "aaaaaaaa-1111-4111-8111-111111111111"
	var stderr bytes.Buffer
	for want, args := range map[time.Duration][]string{
		defaultArchiveWait: {"archive", "--token-file", "/t", id},
		0:                  {"archive", "--token-file", "/t", "--wait", "0", id},
	} {
		if cfg, err := parse(args, &stderr); err != nil || cfg.Wait != want {
			t.Errorf("%v: wait %v, %v", args, cfg.Wait, err)
		}
	}
	if _, err := parse([]string{"unarchive", "--token-file", "/t", "--wait", "1m", id}, &stderr); err == nil {
		t.Error("unarchive took --wait")
	}
}

func TestParseUpdateFlags(t *testing.T) {
	t.Setenv("FLEETD_UPDATE_INTERVAL", "")
	var stderr bytes.Buffer
	cfg, err := parse([]string{"run", "--token-file", "/t"}, &stderr)
	if err != nil || cfg.UpdateInterval != 15*time.Minute || cfg.NoUpdate {
		t.Fatalf("defaults: %+v %v", cfg, err)
	}
	t.Setenv("FLEETD_UPDATE_INTERVAL", "1h")
	if cfg, err = parse([]string{"run", "--token-file", "/t"}, &stderr); err != nil || cfg.UpdateInterval != time.Hour {
		t.Fatalf("env: %+v %v", cfg, err)
	}
	if _, err := parse([]string{"run", "--token-file", "/t", "--update-interval", "10s"}, &stderr); err == nil {
		t.Fatal("a 10s update interval was accepted")
	}
	if cfg, err = parse([]string{"run", "--token-file", "/t", "--no-update"}, &stderr); err != nil || !cfg.NoUpdate {
		t.Fatalf("--no-update: %+v %v", cfg, err)
	}
}

func TestParseRotateFlags(t *testing.T) {
	t.Setenv("XDG_STATE_HOME", "/xdg")
	var stderr bytes.Buffer
	cfg, err := parse([]string{"run", "--token-file", "/t"}, &stderr)
	if err != nil || cfg.NoRotate || cfg.StateDir != "/xdg/fleetd" {
		t.Fatalf("defaults: %+v %v", cfg, err)
	}
	cfg, err = parse([]string{"run", "--token-file", "/t", "--no-rotate", "--state-dir", "/s"}, &stderr)
	if err != nil || !cfg.NoRotate || cfg.StateDir != "/s" {
		t.Fatalf("flags: %+v %v", cfg, err)
	}
}

func TestParseNoTmuxFlag(t *testing.T) {
	var stderr bytes.Buffer
	cfg, err := parse([]string{"run", "--token-file", "/t"}, &stderr)
	if err != nil || cfg.NoTmux {
		t.Fatalf("defaults: %+v %v", cfg, err)
	}
	cfg, err = parse([]string{"run", "--token-file", "/t", "--no-tmux"}, &stderr)
	if err != nil || !cfg.NoTmux {
		t.Fatalf("flags: %+v %v", cfg, err)
	}
}

func TestParseNoUploadFlag(t *testing.T) {
	var stderr bytes.Buffer
	cfg, err := parse([]string{"run", "--token-file", "/t"}, &stderr)
	if err != nil || cfg.NoUpload {
		t.Fatalf("defaults: %+v %v", cfg, err)
	}
	if cfg, err = parse([]string{"run", "--token-file", "/t", "--no-upload"}, &stderr); err != nil || !cfg.NoUpload {
		t.Fatalf("--no-upload: %+v %v", cfg, err)
	}
}

func TestHelpExitsZero(t *testing.T) {
	var out, errb bytes.Buffer
	if code := realMain([]string{"--help"}, &out, &errb); code != 0 {
		t.Fatalf("exit %d", code)
	}
	if code := realMain([]string{"bogus"}, &out, &errb); code != 2 {
		t.Fatalf("exit %d", code)
	}
}

func TestWriteScan(t *testing.T) {
	var b bytes.Buffer
	m := discover.Machine{ID: strings.Repeat("a", 64), Hostname: "h", OS: "linux/amd64", OSUser: "u", ServiceVersion: "dev"}
	rows := []discover.Row{{SessionID: "aaaaaaaa-1111-4111-8111-111111111111", PID: 1, ProcStart: "2", Cwd: "/w", ConfigDir: "/c"}}
	if err := writeScan(&b, m, rows); err != nil {
		t.Fatal(err)
	}
	var got struct {
		Machine  map[string]any   `json:"machine"`
		Sessions []map[string]any `json:"sessions"`
	}
	if err := json.Unmarshal(b.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.Machine["id"] != m.ID || got.Machine["hostname"] != "h" {
		t.Errorf("machine %v", got.Machine)
	}
	if len(got.Sessions) != 1 || got.Sessions[0]["session_id"] != rows[0].SessionID || got.Sessions[0]["cwd"] != "/w" {
		t.Errorf("sessions %v", got.Sessions)
	}
	b.Reset()
	_ = writeScan(&b, m, nil)
	if !strings.Contains(b.String(), `"sessions": []`) {
		t.Errorf("no sessions is not an empty list: %s", b.String())
	}
}

func TestLoopScansOnChange(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	changes := make(chan struct{}, 1)
	var n atomic.Int32
	scanned := make(chan struct{}, 10)
	done := make(chan struct{})
	go func() {
		loop(ctx, time.Hour, changes, func() { n.Add(1); scanned <- struct{}{} }, func(func() bool) {})
		close(done)
	}()
	<-scanned // the first scan, at once
	changes <- struct{}{}
	select {
	case <-scanned:
	case <-time.After(5 * time.Second):
		t.Fatal("no scan after a change")
	}
	cancel()
	<-done
	if n.Load() != 2 {
		t.Fatalf("%d scans", n.Load())
	}
}

// The idle work goes on after a scan while nothing is due, and ends soon after a change, so the
// change's scan does not wait for the rest of it.
func TestLoopsIdleWorkEndsForAChange(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	changes := make(chan struct{}, 1)
	turns := make(chan time.Duration, 10)
	done := make(chan struct{})
	go func() {
		loop(ctx, time.Hour, changes, func() {}, func(due func() bool) {
			start := time.Now()
			for !due() && ctx.Err() == nil {
				if len(turns) == 0 && time.Since(start) > backlogTurn+100*time.Millisecond {
					select {
					case changes <- struct{}{}:
					default:
					}
				}
				time.Sleep(time.Millisecond)
			}
			turns <- time.Since(start)
		})
		close(done)
	}()
	select {
	case d := <-turns:
		if d < backlogTurn {
			t.Errorf("the idle work ended after %v with nothing due", d)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the idle work did not end for a change")
	}
	cancel()
	<-done
}

// The settings read never holds up the start: readSettings returns while core has not answered,
// so run starts the rotator and the registry scans at once. The rotator's capture stays off until
// the read ends, and the uploads wait for it.
func TestTheSettingsReadDoesNotHoldUpTheStart(t *testing.T) {
	release := make(chan struct{})
	read := func(ctx context.Context) (registry.Settings, error) {
		select {
		case <-release:
			return registry.Settings{CaptureLogins: true, SessionFilesUpload: true}, nil
		case <-ctx.Done():
			return registry.Settings{}, ctx.Err()
		}
	}
	rot, err := rotator.New(rotator.Options{StateDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	captured := make(chan bool, 1)
	returned := make(chan *settingsRead, 1)
	go func() {
		returned <- readSettings(context.Background(), read, func(on bool) {
			rot.SetCaptureLogins(on)
			captured <- on
		})
	}()
	var r *settingsRead
	select {
	case r = <-returned:
	case <-time.After(5 * time.Second):
		t.Fatal("readSettings waited for core's answer")
	}
	select {
	case on := <-captured:
		t.Fatalf("capture was set to %v before core answered", on)
	default:
	}
	short, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if _, err := r.wait(short); err == nil {
		t.Fatal("wait answered before core did")
	}
	close(release)
	select {
	case on := <-captured:
		if !on {
			t.Fatal("capture is off after core answered on")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("capture was never set")
	}
	if s, err := r.wait(context.Background()); err != nil || !s.SessionFilesUpload {
		t.Fatalf("wait: %+v %v", s, err)
	}
}

// captureCore is core's rotator routes for a config dir whose login is not in the pool: each
// adoption answers 409 not-held, and each capture stores the login. It counts both calls. Every
// other route answers errOtherRoute and records its name, so the test fails, not the binary.
type captureCore struct {
	adopts, captures atomic.Int32
	mu               sync.Mutex
	other            []string // every other route called, in order
}

var errOtherRoute = errors.New("captureCore: a route the test does not expect")

func (c *captureCore) otherRoute(name string) error {
	c.mu.Lock()
	c.other = append(c.other, name)
	c.mu.Unlock()
	return errOtherRoute
}

func (c *captureCore) Lease(context.Context, string, *rotator.Held) (rotator.LeaseAnswer, error) {
	return rotator.LeaseAnswer{}, c.otherRoute("Lease")
}

func (c *captureCore) LeaseChosen(context.Context, string, *rotator.Held, string) (rotator.LeaseAnswer, error) {
	return rotator.LeaseAnswer{}, c.otherRoute("LeaseChosen")
}

func (c *captureCore) Holding(context.Context, string) (rotator.LeaseAnswer, error) {
	return rotator.LeaseAnswer{}, c.otherRoute("Holding")
}

func (c *captureCore) WriteBack(context.Context, rotator.Held, json.RawMessage, string) (int, error) {
	return 0, c.otherRoute("WriteBack")
}

func (c *captureCore) Renew(context.Context, rotator.Held) (int, error) {
	return 0, c.otherRoute("Renew")
}

func (c *captureCore) Release(context.Context, rotator.Held) error { return c.otherRoute("Release") }

func (c *captureCore) Event(context.Context, rotator.EventBody) (bool, error) {
	return false, c.otherRoute("Event")
}

func (c *captureCore) Rotation(context.Context, rotator.RotationBody) (string, error) {
	return "", c.otherRoute("Rotation")
}

func (c *captureCore) PutRotation(context.Context, string, []rotator.Told, *time.Time) error {
	return c.otherRoute("PutRotation")
}

func (c *captureCore) Continue(context.Context, string) (rotator.ContinueAnswer, error) {
	return rotator.ContinueAnswer{}, c.otherRoute("Continue")
}

func (c *captureCore) Adopt(context.Context, string, string) (rotator.LeaseAnswer, error) {
	c.adopts.Add(1)
	return rotator.LeaseAnswer{}, &registry.ProblemError{Status: 409, Reason: "not-held"}
}

func (c *captureCore) Capture(context.Context, rotator.CaptureBody) (string, string, error) {
	c.captures.Add(1)
	return "captured", "created", nil
}

// run starts the rotator through startRotator, which starts its loop while core has not answered
// the settings read. The loop takes rows before the read ends, so a read that holds up the
// rotator fails this test. The config dir's login is not in the pool and is due for capture at
// each step, but capture stays off until the read ends, and core's setting then turns it on.
func TestStartRotatorRunsTheRotatorBeforeTheSettingsRead(t *testing.T) {
	release := make(chan struct{})
	read := func(ctx context.Context) (registry.Settings, error) {
		select {
		case <-release:
			return registry.Settings{CaptureLogins: true}, nil
		case <-ctx.Done():
			return registry.Settings{}, ctx.Err()
		}
	}
	root := t.TempDir()
	cfgDir := filepath.Join(root, "claude")
	if err := os.MkdirAll(cfgDir, 0o700); err != nil {
		t.Fatal(err)
	}
	creds := `{"claudeAiOauth":{"accessToken":"a","refreshToken":"r","accountUuid":"acct-z"}}`
	if err := os.WriteFile(filepath.Join(cfgDir, ".credentials.json"), []byte(creds), 0o600); err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	now := time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)
	clock := func() time.Time { mu.Lock(); defer mu.Unlock(); return now }
	later := func() { mu.Lock(); defer mu.Unlock(); now = now.Add(rotator.NoRecoveryWait) }
	core := &captureCore{}
	opts := rotator.Options{Core: core, ConfigDirs: []string{cfgDir}, StateDir: filepath.Join(root, "state"),
		Home: root, Now: clock}
	ctx, cancel := context.WithCancel(context.Background())
	rows := make(chan []discover.Row)
	var rotating sync.WaitGroup
	defer rotating.Wait()
	defer cancel()
	returned := make(chan *settingsRead, 1)
	go func() {
		rot, settings := startRotator(ctx, opts, read, rows, time.Hour, &rotating)
		if rot == nil {
			t.Error("no rotator")
		}
		returned <- settings
	}()
	var settings *settingsRead
	select {
	case settings = <-returned:
	case <-time.After(5 * time.Second):
		t.Fatal("startRotator waited for core's answer")
	}
	// send gives the loop rows. The loop takes them only after its last step ends.
	send := func() {
		t.Helper()
		select {
		case rows <- nil:
		case <-time.After(5 * time.Second):
			t.Fatal("the rotator's loop did not take rows")
		}
	}
	for range 2 {
		later()
		send()
	}
	send()
	select {
	case <-settings.done:
		t.Fatal("the settings read ended before core answered")
	default:
	}
	// One adoption for each `later(); send()` step; the last send only waits for step 2 to end.
	if n := core.adopts.Load(); n < 2 {
		t.Fatalf("%d adoptions before core answered, want one at each due step", n)
	}
	if n := core.captures.Load(); n != 0 {
		t.Fatalf("%d captures before the settings read ended, want 0", n)
	}
	close(release)
	select {
	case <-settings.done:
	case <-time.After(5 * time.Second):
		t.Fatal("the settings read did not end after core answered")
	}
	deadline := time.Now().Add(5 * time.Second)
	for core.captures.Load() == 0 && time.Now().Before(deadline) {
		later()
		send()
		send()
	}
	if core.captures.Load() == 0 {
		t.Fatal("no capture after core's setting turned capture on")
	}
	// Stop the loop first, so every call it made is recorded before the check.
	cancel()
	rotating.Wait()
	core.mu.Lock()
	defer core.mu.Unlock()
	if len(core.other) > 0 {
		t.Fatalf("the rotator called core routes this test does not expect: %v", core.other)
	}
}

// rescanCore is captureCore with core's rescan routes. Its rescan is pending once the start read
// of core's settings was asked, and RescanRan marks it done.
type rescanCore struct {
	*captureCore
	startAsked <-chan struct{}
	done       atomic.Int64
	ran        chan int64
}

func (c *rescanCore) RescanState(context.Context) (rotator.RescanState, error) {
	select {
	case <-c.startAsked:
		done := c.done.Load()
		return rotator.RescanState{Seq: 1, DoneSeq: done, Pending: done < 1}, nil
	default:
		return rotator.RescanState{}, nil
	}
}

func (c *rescanCore) RescanRan(_ context.Context, seq int64) error {
	c.done.Store(seq)
	select {
	case c.ran <- seq:
	default:
	}
	return nil
}

// logRecorder is a slog handler that keeps each message it gets.
type logRecorder struct {
	mu   sync.Mutex
	msgs []string
}

func (h *logRecorder) Enabled(context.Context, slog.Level) bool { return true }

func (h *logRecorder) Handle(_ context.Context, r slog.Record) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.msgs = append(h.msgs, r.Message)
	return nil
}

func (h *logRecorder) WithAttrs([]slog.Attr) slog.Handler { return h }

func (h *logRecorder) WithGroup(string) slog.Handler { return h }

func (h *logRecorder) has(msg string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, m := range h.msgs {
		if m == msg {
			return true
		}
	}
	return false
}

// A rescan reads core's settings before the start read ends (#9372). The rescan reads capture
// off, and the start read then answers on. startRotator keeps the rescan's capture and logs that
// it did: the rotator sends no capture at the due steps after the start read ends.
func TestStartRotatorKeepsARescansCaptureWhenTheStartReadEndsLate(t *testing.T) {
	logs := &logRecorder{}
	// slog.SetDefault also sends the log package's output to logs; the cleanup puts both back.
	prev, out, flags := slog.Default(), log.Writer(), log.Flags()
	slog.SetDefault(slog.New(logs))
	t.Cleanup(func() { slog.SetDefault(prev); log.SetOutput(out); log.SetFlags(flags) })

	var reads atomic.Int32
	startAsked := make(chan struct{})
	release := make(chan struct{})
	// The first read is the start read: the rescan is pending only after it was asked.
	read := func(ctx context.Context) (registry.Settings, error) {
		if reads.Add(1) == 1 {
			close(startAsked)
			select {
			case <-release:
				return registry.Settings{CaptureLogins: true}, nil
			case <-ctx.Done():
				return registry.Settings{}, ctx.Err()
			}
		}
		return registry.Settings{CaptureLogins: false}, nil
	}
	root := t.TempDir()
	cfgDir := filepath.Join(root, "claude")
	if err := os.MkdirAll(cfgDir, 0o700); err != nil {
		t.Fatal(err)
	}
	creds := `{"claudeAiOauth":{"accessToken":"a","refreshToken":"r","accountUuid":"acct-z"}}`
	if err := os.WriteFile(filepath.Join(cfgDir, ".credentials.json"), []byte(creds), 0o600); err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	now := time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)
	clock := func() time.Time { mu.Lock(); defer mu.Unlock(); return now }
	later := func() { mu.Lock(); defer mu.Unlock(); now = now.Add(rotator.NoRecoveryWait) }
	core := &rescanCore{captureCore: &captureCore{}, startAsked: startAsked, ran: make(chan int64, 1)}
	opts := rotator.Options{Core: core, ConfigDirs: []string{cfgDir}, StateDir: filepath.Join(root, "state"),
		Home: root, Now: clock}
	ctx, cancel := context.WithCancel(context.Background())
	rows := make(chan []discover.Row)
	var rotating sync.WaitGroup
	defer rotating.Wait()
	defer cancel()
	rot, settings := startRotator(ctx, opts, read, rows, 10*time.Millisecond, &rotating)
	if rot == nil {
		t.Fatal("no rotator")
	}
	select {
	case <-core.ran:
	case <-time.After(5 * time.Second):
		t.Fatal("the rescan did not run")
	}
	select {
	case <-settings.done:
		t.Fatal("the start read ended before the rescan ran")
	default:
	}
	close(release)
	select {
	case <-settings.done:
	case <-time.After(5 * time.Second):
		t.Fatal("the start read did not end after core answered")
	}
	const kept = "fleetd: a rescan read core's settings before the start read ended; fleetd keeps the rescan's login capture"
	deadline := time.Now().Add(5 * time.Second)
	for !logs.has(kept) && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if !logs.has(kept) {
		t.Fatalf("no log line %q", kept)
	}
	// due makes the dir's adoption due and waits for the step that asks core. The second due
	// step starts only after the first one ends, so each capture of the first step is counted.
	due := func() {
		t.Helper()
		n := core.adopts.Load()
		later()
		deadline := time.Now().Add(5 * time.Second)
		for core.adopts.Load() == n && time.Now().Before(deadline) {
			time.Sleep(5 * time.Millisecond)
		}
		if core.adopts.Load() == n {
			t.Fatal("no due step asked core to adopt the dir's login")
		}
	}
	due()
	due()
	if n := core.captures.Load(); n != 0 {
		t.Fatalf("%d captures after the rescan turned capture off, want 0", n)
	}
	// Stop the loops first, so every call they made is recorded before the check.
	cancel()
	rotating.Wait()
	core.mu.Lock()
	defer core.mu.Unlock()
	if len(core.other) > 0 {
		t.Fatalf("the rotator called core routes this test does not expect: %v", core.other)
	}
}

// When the rotator's state does not read, the tmux commands never run: startRotator logs that
// once, so a machine whose spawns and sends all expire says why.
func TestStartRotatorLogsThatTmuxCommandsAreOffWithTheRotator(t *testing.T) {
	logs := &logRecorder{}
	prev, out, flags := slog.Default(), log.Writer(), log.Flags()
	slog.SetDefault(slog.New(logs))
	t.Cleanup(func() { slog.SetDefault(prev); log.SetOutput(out); log.SetFlags(flags) })

	// A file where the state directory should be: the rotator's state does not read.
	state := filepath.Join(t.TempDir(), "state")
	if err := os.WriteFile(state, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	read := func(context.Context) (registry.Settings, error) { return registry.Settings{}, nil }
	opts := rotator.Options{Core: &captureCore{}, StateDir: state, Commands: func(context.Context, int64) {}}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var rotating sync.WaitGroup
	if rot, _ := startRotator(ctx, opts, read, make(chan []discover.Row), time.Hour, &rotating); rot != nil {
		t.Fatal("the rotator started on a state directory that is a file")
	}
	if !logs.has(tmuxCommandsOff) {
		t.Fatalf("no %q line in %v", tmuxCommandsOff, logs.msgs)
	}
}

// Its process names the pane its daemon was started from: only its attach client's pane is its own (#11596).
func TestARotationTypesNothingIntoTheDaemonsPaneOfABackgroundSession(t *testing.T) {
	cmd := exec.Command("sleep", "30")
	cmd.Env = append(os.Environ(), "TMUX=/tmp/none/default,1,0", "TMUX_PANE=%11")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	none := func() []discover.Row { return nil }
	control, _ := tmuxHooks(config{}, nil, "", none, none)
	row := discover.Row{Live: true, PID: cmd.Process.Pid, Kind: discover.KindBackground, Job: "no-such-job", Entrypoint: "cli"}
	if got := control(context.Background(), row); got != "not-in-tmux" {
		t.Fatalf("typed into the daemon's pane: %q", got)
	}
}

func TestServerOf(t *testing.T) {
	for api, want := range map[string]string{
		"https://scadbuddy.example/": "scadbuddy.example:443", "http://10.0.0.2": "10.0.0.2:80",
		"http://localhost:8080/x": "localhost:8080", "https://[fd00::1]:8443": "[fd00::1]:8443", "nowhere": "", "::": "",
	} {
		if got := serverOf(api); got != want {
			t.Errorf("%s: %q, want %q", api, got, want)
		}
	}
}
