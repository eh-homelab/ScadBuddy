package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os/signal"
	"regexp"
	"syscall"
	"time"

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

// defaultArchiveWait is how long `fleetd archive` waits for `fleetd run` to send the sessions'
// files: two scans, and time to send them.
const defaultArchiveWait = 2 * time.Minute

// archivePoll is how often it asks core how far that is.
const archivePoll = 2 * time.Second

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
	marked, code := setArchived(ctx, client, m.ID, cfg.Sessions, cfg.Command == "archive", stdout, stderr)
	if cfg.Command == "archive" && len(marked) > 0 && !waitForFiles(ctx, client, m.ID, marked, cfg.Wait, archivePoll, stdout, stderr) {
		code = 1
	}
	return code
}

// setArchived sets or clears the archive mark of each session on this machine, prints a line for
// each, and goes on after one that core refuses. It answers the sessions it marked, and the exit
// code: 1 when any failed.
func setArchived(ctx context.Context, client *registry.Client, machineID string, sessions []string, archived bool,
	stdout, stderr io.Writer) ([]string, int) {
	did := "unarchived"
	if archived {
		did = "archived"
	}
	var marked []string
	code := 0
	for _, id := range sessions {
		if _, err := client.SetArchived(ctx, machineID, id, archived); err != nil {
			fmt.Fprintf(stderr, "fleetd: %s is not %s: %v\n", id, did, err)
			code = 1
			continue
		}
		marked = append(marked, id)
		fmt.Fprintf(stdout, "%s %s\n", did, id)
	}
	return marked, code
}

// waitForFiles waits up to wait for this machine's `fleetd run` to send the archived sessions'
// unsent files, and prints how each ended. It answers false when a file is, or may be, on this
// machine alone. With core's upload setting off nothing is sent: it says so once, which is no failure.
func waitForFiles(ctx context.Context, client *registry.Client, machineID string, sessions []string,
	wait, poll time.Duration, stdout, stderr io.Writer) bool {
	if s, err := client.Settings(ctx); err == nil && !s.SessionFilesUpload {
		fmt.Fprintln(stderr, "fleetd: uploads are off in ScadBuddy's settings, so the files not sent before stay on this machine only")
		return true
	}
	deadline := time.Now().Add(wait)
	last, failed := map[string]*registry.PushState{}, map[string]error{}
	unsent := 0
	for left := sessions; len(left) > 0; {
		var next []string
		final := ctx.Err() != nil || !time.Now().Add(poll).Before(deadline)
		for _, id := range left {
			push, err := client.ArchivePush(ctx, machineID, id)
			failed[id] = err
			if err == nil {
				last[id] = push
			}
			switch {
			case err == nil && push != nil && push.Unsent != nil && *push.Unsent == 0:
				if push.Files != nil && *push.Files > 0 {
					fmt.Fprintf(stdout, "sent %s: all %d of its files are in ScadBuddy\n", id, *push.Files)
				} else {
					fmt.Fprintf(stdout, "sent %s: this machine has no file of it left\n", id)
				}
			case final || err == nil && push == nil || refusedRead(err):
				unsent++
				fmt.Fprintf(stderr, "fleetd: %s is archived, but %s\n", id, unsentText(last[id], failed[id]))
			default:
				next = append(next, id)
			}
		}
		left = next
		if len(left) == 0 {
			break
		}
		select {
		case <-ctx.Done():
		case <-time.After(poll):
		}
	}
	return unsent == 0
}

// refusedRead is an answer to the push's read that asking again does not change: a core without
// the route, or a refusal.
func refusedRead(err error) bool {
	var p *registry.ProblemError
	return errors.Is(err, registry.ErrRouteMissing) ||
		errors.As(err, &p) && p.Status >= 400 && p.Status < 500 && p.Status != http.StatusTooManyRequests
}

// unsentText is why an archived session's files may be on this machine only, from the last
// answer about its push and the last read's failure.
func unsentText(push *registry.PushState, failed error) string {
	switch {
	case push != nil && push.Unsent != nil && push.Files != nil:
		return fmt.Sprintf("%d of its %d files are still on this machine only; `fleetd run` goes on sending them, "+
			"and its log names each file it cannot send", *push.Unsent, *push.Files)
	case failed != nil:
		return fmt.Sprintf("whether its files are sent did not read: %v", failed)
	}
	return "`fleetd run` has not said that its files are sent; they may be on this machine only"
}
