package main

import (
	"context"
	"encoding/base64"
	"log/slog"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"go.temporal.io/sdk/client"
	"go.temporal.io/sdk/log"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/devices"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/fleet"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
	"github.com/eh-homelab/ScadBuddy/tools/go/pgkit/seal"
)

// TestTheDeviceRetentionRunsOnTemporal starts a Temporal dev server and core with the area
// devices (#8251): core makes the retention Schedule, which runs once at once, and its devices
// worker deletes a call that ended 8 days ago, with its hold.
func TestTheDeviceRetentionRunsOnTemporal(t *testing.T) {
	cli := temporalCLI(t)
	setWorkerRetry(t, 100*time.Millisecond)
	pool := testdb.New(t)
	ctx := context.Background()
	var call string
	if err := pool.QueryRow(ctx, `WITH d AS (
		INSERT INTO devices (owner, name, model, app_version, capabilities)
		VALUES ('user:i#me', 'Phone', 'Pixel', '1.0', ARRAY['nfc.read']) RETURNING id)
	INSERT INTO device_calls (device_id, caller, caller_kind, method, timeout_s, created_at, deadline, outcome, ended_at)
		SELECT id, 'user:i#me', 'person', 'nfc.read', 60, now() - interval '8 days', now() - interval '8 days',
		'error', now() - interval '8 days' FROM d RETURNING id::text`).Scan(&call); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO blob_refs (key, holder_kind, holder_id) VALUES ('tag_dump-x', 'device_call', $1)`, call); err != nil {
		t.Fatal(err)
	}

	temporalAddress, c := startTemporal(t, cli)
	runCore(t, map[string]string{
		"SCADBUDDY_CORE_UPSTREAM":               "http://127.0.0.1:1",
		"SCADBUDDY_DATABASE_URL":                pool.Config().ConnString(),
		"SCADBUDDY_CORE_LISTEN":                 freeAddress(t),
		"SCADBUDDY_CORE_AREAS":                  "devices",
		"SCADBUDDY_TEMPORAL_ADDRESS":            temporalAddress,
		"SCADBUDDY_TEMPORAL_TASK_QUEUE_DEVICES": "devices-test",
	})

	waitForNone(t, pool, `SELECT (SELECT count(*) FROM device_calls) + (SELECT count(*) FROM blob_refs
		WHERE holder_kind = 'device_call')`)
	d, err := c.ScheduleClient().GetHandle(ctx, devices.RetentionScheduleID("devices-test")).Describe(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if every := d.Schedule.Spec.Intervals[0].Every; every != devices.RetentionEvery {
		t.Errorf("every %v", every)
	}
	// A second start brings the Schedule to the build's spec and stops with no error.
	if err := devices.EnsureRetentionSchedule(ctx, c, "devices-test"); err != nil {
		t.Fatal(err)
	}
}

// TestTheFleetTextExpiryRunsOnTemporal starts a Temporal dev server and core with the area
// fleet-logins (#9527): core makes the text expiry Schedule, which runs once at once, and its
// fleet worker clears an expired send's text with no poll or read.
func TestTheFleetTextExpiryRunsOnTemporal(t *testing.T) {
	cli := temporalCLI(t)
	setWorkerRetry(t, 100*time.Millisecond)
	pool := testdb.New(t)
	ctx := context.Background()
	if _, err := pool.Exec(ctx, `WITH m AS (INSERT INTO fleet_machines (id, token_id, hostname, os, os_user, service_version)
		VALUES (repeat('a', 64), 'a1b2c3d4e5f60718', 'laptop', 'linux', 'me', '1') RETURNING id)
	INSERT INTO fleet_machine_commands (id, machine_id, kind, session_id, text, text_length, requested_by, requested_at)
		SELECT gen_random_uuid(), id, 'send', gen_random_uuid(), 'hi', 2, 'user:i#me', now() - interval '6 minutes'
		FROM m`); err != nil {
		t.Fatal(err)
	}
	kek := filepath.Join(t.TempDir(), "kek")
	if err := os.WriteFile(kek, []byte(base64.StdEncoding.EncodeToString(make([]byte, 32))+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	temporalAddress, c := startTemporal(t, cli)
	runCore(t, map[string]string{
		"SCADBUDDY_CORE_UPSTREAM":             "http://127.0.0.1:1",
		"SCADBUDDY_DATABASE_URL":              pool.Config().ConnString(),
		"SCADBUDDY_CORE_LISTEN":               freeAddress(t),
		"SCADBUDDY_CORE_AREAS":                "fleet, fleet-logins",
		seal.Variable:                         kek,
		"SCADBUDDY_TEMPORAL_ADDRESS":          temporalAddress,
		"SCADBUDDY_TEMPORAL_TASK_QUEUE_FLEET": "fleet-test",
	})

	waitForNone(t, pool, `SELECT count(*) FROM fleet_machine_commands WHERE text IS NOT NULL`)
	d, err := c.ScheduleClient().GetHandle(ctx, fleet.TextExpiryScheduleID("fleet-test")).Describe(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if every := d.Schedule.Spec.Intervals[0].Every; every != fleet.TextExpiryEvery {
		t.Errorf("every %v", every)
	}
	// A second start brings the Schedule to the build's spec and stops with no error.
	if err := fleet.EnsureTextExpirySchedule(ctx, c, "fleet-test"); err != nil {
		t.Fatal(err)
	}
}

// TestTheFleetUploadRetentionRunsOnTemporal starts a Temporal dev server and core with the area
// fleet-files (#9617): core makes the retention Schedule, which runs once at once, and its fleet
// worker deletes an ended session's uploads older than fleet_uploads_max_age_days.
func TestTheFleetUploadRetentionRunsOnTemporal(t *testing.T) {
	cli := temporalCLI(t)
	setWorkerRetry(t, 100*time.Millisecond)
	pool := testdb.New(t)
	ctx := context.Background()
	if _, err := pool.Exec(ctx, `WITH m AS (INSERT INTO fleet_machines (id, token_id, hostname, os, os_user, service_version)
		VALUES (repeat('a', 64), 'a1b2c3d4e5f60718', 'laptop', 'linux', 'me', '1') RETURNING id),
	o AS (INSERT INTO fleet_session_owners (session_id, principal) VALUES (gen_random_uuid(), 'user:i#me') RETURNING session_id),
	h AS (INSERT INTO fleet_session_hosts (session_id, machine_id, config_dir, live)
		SELECT o.session_id, m.id, '/home/me/.claude', false FROM o, m RETURNING session_id, machine_id)
	INSERT INTO fleet_session_files (session_id, machine_id, path, kind, media_type, updated_at)
		SELECT session_id, machine_id, 'transcript.jsonl', 'transcript', 'application/x-ndjson', now() - interval '40 days'
		FROM h`); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO settings (name, value) VALUES ($1, '30')`, fleet.AgeSetting); err != nil {
		t.Fatal(err)
	}
	kek := filepath.Join(t.TempDir(), "kek")
	if err := os.WriteFile(kek, []byte(base64.StdEncoding.EncodeToString(make([]byte, 32))+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	temporalAddress, c := startTemporal(t, cli)
	runCore(t, map[string]string{
		"SCADBUDDY_CORE_UPSTREAM":             "http://127.0.0.1:1",
		"SCADBUDDY_DATABASE_URL":              pool.Config().ConnString(),
		"SCADBUDDY_CORE_LISTEN":               freeAddress(t),
		"SCADBUDDY_CORE_AREAS":                "fleet-files",
		seal.Variable:                         kek,
		"SCADBUDDY_TEMPORAL_ADDRESS":          temporalAddress,
		"SCADBUDDY_TEMPORAL_TASK_QUEUE_FLEET": "fleet-test",
	})

	waitForNone(t, pool, `SELECT count(*) FROM fleet_session_files`)
	d, err := c.ScheduleClient().GetHandle(ctx, fleet.RetentionScheduleID("fleet-test")).Describe(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if every := d.Schedule.Spec.Intervals[0].Every; every != fleet.RetentionEvery {
		t.Errorf("every %v", every)
	}
	// A second start brings the Schedule to the build's spec and stops with no error.
	if err := fleet.EnsureRetentionSchedule(ctx, c, "fleet-test"); err != nil {
		t.Fatal(err)
	}
}

// temporalCLI is the temporal CLI's path; the test skips without it, except in CI.
func temporalCLI(t *testing.T) string {
	t.Helper()
	cli, err := exec.LookPath("temporal")
	if err != nil {
		if os.Getenv("GITHUB_ACTIONS") == "true" {
			t.Fatal("the temporal CLI is not on PATH; go-module-ci.yml installs it")
		}
		t.Skip("the temporal CLI is not on PATH")
	}
	return cli
}

// startTemporal starts a Temporal dev server with the namespace scadbuddy and answers its address
// and a client of it, which the test's cleanup closes.
func startTemporal(t *testing.T, cli string) (string, client.Client) {
	t.Helper()
	temporalAddress := freeAddress(t)
	_, port, _ := net.SplitHostPort(temporalAddress)
	server := exec.Command(cli, "server", "start-dev", "--headless", "--ip", "127.0.0.1", "--port", port,
		"--ui-port", strings.Split(freeAddress(t), ":")[1], "--namespace", "scadbuddy", "--log-level", "error")
	if err := server.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = server.Process.Kill()
		_ = server.Wait()
	})
	dial := func() (client.Client, error) {
		return client.Dial(client.Options{HostPort: temporalAddress, Namespace: "scadbuddy",
			Logger: log.NewStructuredLogger(slog.New(slog.DiscardHandler))})
	}
	c, err := dial()
	for deadline := time.Now().Add(30 * time.Second); err != nil; {
		if time.Now().After(deadline) {
			t.Fatal(err)
		}
		time.Sleep(200 * time.Millisecond)
		c, err = dial()
	}
	t.Cleanup(c.Close)
	return temporalAddress, c
}

// runCore runs core with env until the test ends.
func runCore(t *testing.T, env map[string]string) {
	t.Helper()
	runCtx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- run(runCtx, func(k string) (string, bool) { v, ok := env[k]; return v, ok }, nil) }()
	t.Cleanup(func() {
		cancel()
		select {
		case <-done:
		case <-time.After(30 * time.Second):
			t.Error("run did not stop")
		}
	})
}

// waitForNone waits up to a minute for the count query to answer 0.
func waitForNone(t *testing.T, pool *pgxpool.Pool, query string) {
	t.Helper()
	var left int
	for deadline := time.Now().Add(60 * time.Second); ; {
		if err := pool.QueryRow(context.Background(), query).Scan(&left); err != nil {
			t.Fatal(err)
		}
		if left == 0 {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("%d rows left", left)
		}
		time.Sleep(200 * time.Millisecond)
	}
}
