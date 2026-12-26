// Command scadbuddy-fleet-desktop opens remote desktops for ScadBuddy's Fleet (#11897): the package
// desktop over the process's environment (the module's README). tools/go/fleet/Dockerfile builds it
// into the fleet image, beside deskview.
package main

import (
	"context"
	"crypto/tls"
	"errors"
	"flag"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	desktop "github.com/eh-homelab/ScadBuddy/tools/go/fleetdesktop"
	"github.com/eh-homelab/ScadBuddy/tools/go/telemetry"
)

const serviceName = "scadbuddy-fleet-desktop"

func main() {
	flag.Parse() // --help
	os.Exit(start())
}

func env(name, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(name)); v != "" {
		return v
	}
	return fallback
}

func start() int {
	slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stderr, nil)))
	policy, err := desktop.ParsePolicy(os.Getenv("FLEETDESKTOP_DENY_NETWORKS"))
	if err != nil {
		slog.Error(serviceName+": refused to start: FLEETDESKTOP_DENY_NETWORKS", "error", err.Error())
		return 2
	}
	if len(policy.Denied) == 0 {
		// Without it a person could reach every pod and Service of the cluster.
		slog.Error(serviceName + ": refused to start: FLEETDESKTOP_DENY_NETWORKS must name the cluster's pod and Service networks")
		return 2
	}
	// Core's proof that it is core, and this server's that it is the one core means.
	proof, err := desktop.ServerTLS(os.Getenv("FLEETDESKTOP_TLS_DIR"))
	if err != nil {
		slog.Error(serviceName+": refused to start: FLEETDESKTOP_TLS_DIR", "error", err.Error())
		return 2
	}
	tel, err := telemetry.Start(telemetry.Options{ServiceName: serviceName})
	if err != nil {
		slog.Error("telemetry is off", "reason", err.Error())
		tel = &telemetry.Telemetry{}
	}
	tel.SetDefaultLogger(slog.NewJSONHandler(os.Stderr, nil), serviceName, nil)
	defer func() {
		flush, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		tel.Shutdown(flush)
	}()
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	hub := &desktop.Hub{Helper: env("FLEETDESKTOP_HELPER", "/usr/local/bin/deskview"), Policy: policy,
		Resolver: net.DefaultResolver, Limits: desktop.Defaults, Log: slog.Default()}
	if err := run(ctx, env("FLEETDESKTOP_LISTEN", ":8085"), proof, hub, tel); err != nil {
		slog.Error(serviceName+": stopped", "error", err.Error())
		return 1
	}
	return 0
}

func run(ctx context.Context, listen string, proof *tls.Config, hub *desktop.Hub, tel *telemetry.Telemetry) error {
	server := &desktop.Server{Hub: hub, Log: hub.Log}
	listener, err := net.Listen("tcp", listen)
	if err != nil {
		return err
	}
	// No WriteTimeout: a picture is long, and the desktop's limits bound each write.
	srv := &http.Server{Handler: tel.Server(server.Handler(), "/healthz"), ReadHeaderTimeout: 10 * time.Second}
	failed := make(chan error, 1)
	go func() { failed <- srv.Serve(tls.NewListener(listener, proof)) }()
	hub.Log.Info(serviceName+" listens", "address", listener.Addr().String())
	select {
	case err = <-failed:
	case <-ctx.Done():
	}
	drain, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	// The desktops first: their streams and sockets end with them.
	err = errors.Join(err, hub.Close(drain), srv.Shutdown(drain))
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}
