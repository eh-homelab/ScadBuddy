package main

import (
	"context"
	"log/slog"
	"net"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"go.temporal.io/sdk/client"
	"go.temporal.io/sdk/log"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/devices"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

// TestTheDeviceRetentionRunsOnTemporal starts a Temporal dev server and core with the area
// devices (#8251): core makes the retention Schedule, which runs once at once, and its devices
// worker deletes a call that ended 8 days ago, with its hold.
func TestTheDeviceRetentionRunsOnTemporal(t *testing.T) {
	cli, err := exec.LookPath("temporal")
	if err != nil {
		if os.Getenv("GITHUB_ACTIONS") == "true" {
			t.Fatal("the temporal CLI is not on PATH; go-module-ci.yml installs it")
		}
		t.Skip("the temporal CLI is not on PATH")
	}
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
	c, err := client.Dial(client.Options{HostPort: temporalAddress, Namespace: "scadbuddy",
		Logger: log.NewStructuredLogger(slog.New(slog.DiscardHandler))})
	for deadline := time.Now().Add(30 * time.Second); err != nil; {
		if time.Now().After(deadline) {
			t.Fatal(err)
		}
		time.Sleep(200 * time.Millisecond)
		c, err = client.Dial(client.Options{HostPort: temporalAddress, Namespace: "scadbuddy",
			Logger: log.NewStructuredLogger(slog.New(slog.DiscardHandler))})
	}
	defer c.Close()

	env := map[string]string{
		"SCADBUDDY_CORE_UPSTREAM":               "http://127.0.0.1:1",
		"SCADBUDDY_DATABASE_URL":                pool.Config().ConnString(),
		"SCADBUDDY_CORE_LISTEN":                 freeAddress(t),
		"SCADBUDDY_CORE_AREAS":                  "devices",
		"SCADBUDDY_TEMPORAL_ADDRESS":            temporalAddress,
		"SCADBUDDY_TEMPORAL_TASK_QUEUE_DEVICES": "devices-test",
	}
	runCtx, cancel := context.WithCancel(ctx)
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

	var left int
	for deadline := time.Now().Add(60 * time.Second); ; {
		if err := pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM device_calls) + (SELECT count(*) FROM blob_refs
			WHERE holder_kind = 'device_call')`).Scan(&left); err != nil {
			t.Fatal(err)
		}
		if left == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("%d rows left", left)
		}
		time.Sleep(200 * time.Millisecond)
	}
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
