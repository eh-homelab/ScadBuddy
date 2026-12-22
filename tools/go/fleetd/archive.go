package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os/signal"
	"regexp"
	"syscall"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/registry"
)

// sessionIDPattern is a Claude Code session id, as `fleetd scan` prints it: a UUID. The
// `session_…` id in a claude.ai address is another id, which the registry does not know.
var sessionIDPattern = regexp.MustCompile(`^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$`)

// checkArchive takes archive's and unarchive's session ids into cfg, and checks them and the
// flags before anything is sent.
func checkArchive(cfg *config, ids []string) error {
	if len(ids) == 0 {
		return fmt.Errorf("%s needs a session id: `fleetd scan` prints this machine's", cfg.Command)
	}
	for _, id := range ids {
		if !sessionIDPattern.MatchString(id) {
			return fmt.Errorf("%q is not a session id like the ones `fleetd scan` prints", id)
		}
	}
	if _, err := registry.CheckAPI(cfg.API); err != nil {
		return err
	}
	if cfg.TokenFile == "" {
		return errors.New("no token file: pass --token-file or set $FLEETD_TOKEN_FILE")
	}
	cfg.Sessions = ids
	return nil
}

// archive runs `fleetd archive` and `fleetd unarchive` (#11410).
func archive(cfg config, stdout, stderr io.Writer) int {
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
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	return setArchived(ctx, client, m.ID, cfg.Sessions, cfg.Command == "archive", stdout, stderr)
}

// setArchived sets or clears the archive mark of each session on this machine, prints a line for
// each, and goes on after one that core refuses. It answers the exit code: 1 when any failed.
func setArchived(ctx context.Context, client *registry.Client, machineID string, sessions []string, archived bool,
	stdout, stderr io.Writer) int {
	did := "unarchived"
	if archived {
		did = "archived"
	}
	code := 0
	for _, id := range sessions {
		if err := client.SetArchived(ctx, machineID, id, archived); err != nil {
			fmt.Fprintf(stderr, "fleetd: %s is not %s: %v\n", id, did, err)
			code = 1
			continue
		}
		fmt.Fprintf(stdout, "%s %s\n", did, id)
	}
	return code
}
