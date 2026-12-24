package main

// `fleetd shell`, the program of a recorded shell's tmux pane (#11495, internal/shell).

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/registry"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/shell"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/tmux"
)

var shellIDPattern = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

func checkShell(cfg *config, args []string) error {
	if len(args) != 1 || !shellIDPattern.MatchString(args[0]) {
		return errors.New("shell takes the id of one shell")
	}
	cfg.Shell = args[0]
	if _, err := registry.CheckAPI(cfg.API); err != nil {
		return err
	}
	if cfg.TokenFile == "" {
		return errors.New("no token file: pass --token-file or set $FLEETD_TOKEN_FILE")
	}
	return nil
}

// shellCommand is the command line that records a shell: this binary, by its path as it is now. A
// release that replaces the binary keeps the path (internal/update).
func shellCommand(cfg config) func(id string) []string {
	exe, err := os.Executable()
	if err == nil {
		exe, err = filepath.EvalSymlinks(exe)
	}
	if err != nil {
		slog.Warn("fleetd: shells are off: this binary's path does not read", "err", err)
		return nil
	}
	token := cfg.TokenFile
	if abs, err := filepath.Abs(token); err == nil {
		token = abs
	}
	return func(id string) []string {
		return []string{exe, "shell", "--api", cfg.API, "--token-file", token, id}
	}
}

// recordShell runs the shell on this terminal and answers its exit status.
func recordShell(cfg config, stderr io.Writer) int {
	// The pane is the person's: a log line would be drawn into it.
	slog.SetDefault(slog.New(slog.DiscardHandler))
	m, err := readMachine()
	if err != nil {
		fmt.Fprintf(stderr, "fleetd: reading the machine's id: %v\n", err)
		return 1
	}
	client, err := registry.New(cfg.API, cfg.TokenFile)
	if err != nil {
		fmt.Fprintf(stderr, "fleetd: %v\n", err)
		return 1
	}
	code, err := shell.Run(context.Background(), shell.Options{
		Core: &shell.HTTPCore{Client: client, MachineID: m.ID, ShellID: cfg.Shell},
		In:   os.Stdin, Out: os.Stdout, Env: os.Environ(), Tmux: tmux.Exec{},
	})
	if err != nil {
		fmt.Fprintf(stderr, "fleetd: %v\n", err)
	}
	return code
}
