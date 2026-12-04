package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/http/pprof"
	"time"
)

// checkPprofAddr refuses a --pprof address whose host is not loopback: 127.0.0.1 (or another
// 127/8 address), ::1 or localhost. The profiles show the process's memory and stacks, so
// they never listen where another machine can reach them.
func checkPprofAddr(addr string) error {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return fmt.Errorf("--pprof %q: %v", addr, err)
	}
	if port == "" {
		return fmt.Errorf("--pprof %q: no port", addr)
	}
	if host == "localhost" {
		return nil
	}
	if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
		return nil
	}
	return fmt.Errorf("--pprof %q: the host must be loopback (127.0.0.1, ::1 or localhost)", addr)
}

// pprofMux serves net/http/pprof's handlers under /debug/pprof/ on a mux of its own, never
// http.DefaultServeMux.
func pprofMux() *http.ServeMux {
	mux := http.NewServeMux()
	mux.HandleFunc("/debug/pprof/", pprof.Index)
	mux.HandleFunc("/debug/pprof/cmdline", pprof.Cmdline)
	mux.HandleFunc("/debug/pprof/profile", pprof.Profile)
	mux.HandleFunc("/debug/pprof/symbol", pprof.Symbol)
	mux.HandleFunc("/debug/pprof/trace", pprof.Trace)
	return mux
}

// startPprof listens on addr, which checkPprofAddr took, and serves pprofMux. It refuses a
// listener whose bound address is not loopback (a "localhost" that resolves elsewhere). It
// returns the bound address and a stop that closes the server and waits for it.
func startPprof(addr string) (string, func(), error) {
	if err := checkPprofAddr(addr); err != nil {
		return "", nil, err
	}
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return "", nil, fmt.Errorf("--pprof: %w", err)
	}
	bound, ok := ln.Addr().(*net.TCPAddr)
	if !ok || !bound.IP.IsLoopback() {
		ln.Close()
		return "", nil, fmt.Errorf("--pprof %q: bound %s, which is not loopback", addr, ln.Addr())
	}
	srv := &http.Server{Handler: pprofMux(), ReadHeaderTimeout: 10 * time.Second}
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = srv.Serve(ln)
	}()
	stop := func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		// A 30 s CPU profile still running is cut off: the re-exec needs the port.
		if err := srv.Shutdown(ctx); err != nil {
			slog.Debug("fleetd: pprof shutdown", "addr", bound, "err", err)
			if errors.Is(err, context.DeadlineExceeded) {
				if err := srv.Close(); err != nil {
					slog.Debug("fleetd: pprof close", "addr", bound, "err", err)
				}
			}
		}
		<-done
	}
	return bound.String(), stop, nil
}
