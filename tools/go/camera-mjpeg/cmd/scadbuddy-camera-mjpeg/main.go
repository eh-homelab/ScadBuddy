// Command scadbuddy-camera-mjpeg is the camera live edge's MJPEG server (#10736): the
// package mjpeg over the process's environment (docs/features/printer-cameras.md, "MJPEG"). The Dockerfile's camera-edge
// stage builds it into the edge image, beside MediaMTX and ffmpeg.
package main

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	mjpeg "github.com/eh-homelab/ScadBuddy/tools/go/camera-mjpeg"
	"github.com/eh-homelab/ScadBuddy/tools/go/telemetry"
)

const serviceName = "scadbuddy-camera-mjpeg"

// stopTimeout bounds the stop: the transcoders, then the open streams.
const stopTimeout = 10 * time.Second

func main() {
	os.Exit(start())
}

func start() int {
	slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stderr, nil)))
	cfg, err := mjpeg.Load(os.LookupEnv)
	if err != nil {
		slog.Error(serviceName+": refused to start", "error", err.Error())
		return 2
	}
	tel, err := telemetry.Start(telemetry.Options{ServiceName: serviceName})
	if err != nil {
		// A bad OTEL_* variable turns telemetry off; it never stops the server.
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
	if err := run(ctx, cfg, tel); err != nil {
		slog.Error(serviceName+": stopped", "error", err.Error())
		return 1
	}
	return 0
}

func run(ctx context.Context, cfg mjpeg.Config, tel *telemetry.Telemetry) error {
	log := slog.Default()
	hub := mjpeg.NewHub(cfg, mjpeg.Defaults, nil, log)
	server := &mjpeg.Server{Hub: hub, Config: cfg, Timing: mjpeg.Defaults, Log: log}
	listener, err := net.Listen("tcp", cfg.Listen)
	if err != nil {
		return err
	}
	// No WriteTimeout: a stream is long, and Timing bounds each write and its lifetime.
	srv := &http.Server{Handler: tel.Server(server.Handler(), "/healthz"), ReadHeaderTimeout: 10 * time.Second}
	failed := make(chan error, 1)
	go func() { failed <- srv.Serve(listener) }()
	log.Info(serviceName+" listens", "address", listener.Addr().String(),
		"fps", cfg.FPS, "width", cfg.Width, "viewers_per_printer", cfg.Viewers, "printers", cfg.Printers)
	select {
	case err = <-failed:
	case <-ctx.Done():
	}
	drain, cancel := context.WithTimeout(context.Background(), stopTimeout)
	defer cancel()
	// The transcoders first: their viewers' streams end with them, so the server's
	// Shutdown then has no open stream to wait for.
	err = errors.Join(err, hub.Close(drain), srv.Shutdown(drain))
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}
