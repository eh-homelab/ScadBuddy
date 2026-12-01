package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"os"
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
		loop(ctx, time.Hour, changes, func() { n.Add(1); scanned <- struct{}{} })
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
