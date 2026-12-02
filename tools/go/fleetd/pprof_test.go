package main

import (
	"bytes"
	"io"
	"net/http"
	"strings"
	"testing"
)

func TestCheckPprofAddr(t *testing.T) {
	for _, addr := range []string{"127.0.0.1:6061", "[::1]:6061", "localhost:6061", "127.0.0.2:0", "localhost:0"} {
		if err := checkPprofAddr(addr); err != nil {
			t.Errorf("%q refused: %v", addr, err)
		}
	}
	for _, addr := range []string{":6061", "0.0.0.0:6061", "[::]:6061", "192.168.1.5:6061", "example.com:6061", "127.0.0.1", "127.0.0.1:", "localhost.example.com:6061"} {
		if err := checkPprofAddr(addr); err == nil {
			t.Errorf("%q taken", addr)
		}
	}
}

func TestParsePprofFlag(t *testing.T) {
	var stderr bytes.Buffer
	t.Setenv("FLEETD_PPROF", "")
	cfg, err := parse([]string{"run", "--token-file", "/t"}, &stderr)
	if err != nil || cfg.Pprof != "" {
		t.Fatalf("defaults: %+v %v", cfg, err)
	}
	if cfg, err = parse([]string{"run", "--token-file", "/t", "--pprof", "127.0.0.1:6061"}, &stderr); err != nil || cfg.Pprof != "127.0.0.1:6061" {
		t.Fatalf("--pprof: %+v %v", cfg, err)
	}
	if _, err := parse([]string{"run", "--token-file", "/t", "--pprof", "0.0.0.0:6061"}, &stderr); err == nil || !strings.Contains(err.Error(), "loopback") {
		t.Fatalf("0.0.0.0 taken: %v", err)
	}
	t.Setenv("FLEETD_PPROF", "localhost:6062")
	if cfg, err = parse([]string{"run", "--token-file", "/t"}, &stderr); err != nil || cfg.Pprof != "localhost:6062" {
		t.Fatalf("$FLEETD_PPROF: %+v %v", cfg, err)
	}
}

func TestStartPprof(t *testing.T) {
	if _, _, err := startPprof("0.0.0.0:0"); err == nil {
		t.Fatal("0.0.0.0 served")
	}
	bound, stop, err := startPprof("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	resp, err := http.Get("http://" + bound + "/debug/pprof/")
	if err != nil {
		stop()
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), "heap") {
		stop()
		t.Fatalf("index: %d %q", resp.StatusCode, body)
	}
	stop()
	http.DefaultClient.CloseIdleConnections()
	if _, err := http.Get("http://" + bound + "/debug/pprof/"); err == nil {
		t.Fatal("still answering after stop")
	}
	// The port is free again, as the re-exec'd binary needs.
	_, stop2, err := startPprof(bound)
	if err != nil {
		t.Fatalf("rebind %s: %v", bound, err)
	}
	stop2()
}
