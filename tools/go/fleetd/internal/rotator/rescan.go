package rotator

// A machine's rescan (#9297): a person asks, on the Fleet page, that this machine's fleetd look at
// its config dirs' logins again with no restart. Core keeps the request as a number on the
// machine's row. WatchRescans reads it every interval (GET …/machines/{machine_id}/rescan), and
// for a pending one it reads core's settings again, has the rotator forget what it learned this
// run about each dir's login and step at once (Rescan), then tells core the request ran (POST
// …/machines/{machine_id}/rescan {seq}). A request runs once: core keeps the last seq that ran.

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/claudecreds"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/registry"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/remotecontrol"
)

// RescanState is core's answer about the machine's rescan.
type RescanState struct {
	Seq     int64 `json:"seq"`
	DoneSeq int64 `json:"done_seq"`
	Pending bool  `json:"pending"`
	// Commands is how many of a person's tmux commands wait for this machine (#9413); an older
	// core leaves it out, which reads as none.
	Commands int64 `json:"commands"`
	// Login is a person's say over the machine's login (choice.go); an older core leaves it out.
	Login *LoginSay `json:"login"`
	// RemoteFolders are the folders where fleetd keeps a Remote Control server (#11804); nil from an
	// older core, which reads as "not known", not as none.
	RemoteFolders *[]remotecontrol.Folder `json:"remote_folders"`
	// ReopenSessions is whether fleetd may open the machine's sessions again after a reboot (#11817);
	// nil from an older core.
	ReopenSessions *bool `json:"reopen_sessions"`
}

// RescanCore is core's rescan routes for one machine.
type RescanCore interface {
	// RescanState reads the machine's rescan.
	RescanState(ctx context.Context) (RescanState, error)
	// RescanRan tells core that fleetd ran the rescan seq.
	RescanRan(ctx context.Context, seq int64) error
}

func (c *HTTPCore) rescanPath() string { return "/machines/" + url.PathEscape(c.MachineID) + "/rescan" }

// RescanState reads the machine's rescan.
func (c *HTTPCore) RescanState(ctx context.Context) (RescanState, error) {
	var out RescanState
	err := c.Client.Call(ctx, http.MethodGet, c.rescanPath(), nil, &out)
	return out, err
}

// RescanRan tells core that fleetd ran the rescan seq.
func (c *HTTPCore) RescanRan(ctx context.Context, seq int64) error {
	return c.Client.Call(ctx, http.MethodPost, c.rescanPath(), map[string]int64{"seq": seq}, nil)
}

// Rescan has the rotator forget what it learned this run about each config dir's login, then
// step at once. It runs on the rotator's own goroutine (Run), so it waits until Run takes it, or
// ctx ends. It never touches a lease, a pending release or a rotation in progress: only the
// memory that keeps the rotator from looking again.
func (r *Rotator) Rescan(ctx context.Context) error {
	done := make(chan struct{})
	select {
	case r.rescans <- done:
	case <-ctx.Done():
		return ctx.Err()
	}
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// forget is the rescan's reset. For each dir: a capture may be sent again (captured, the token's
// refusal, and core's capture-off for the run), a dir with no holding asks core at
// once (waitUntil and lastAttempt, which hold the adoption for NoRecoveryWait after a not-held),
// a holding's login is written back at the next step (a zero stamp), which shows a login of
// another account at once, and the logs that are written once a run are written again.
func (r *Rotator) forget() {
	r.captureOff = false
	for _, d := range r.dirs {
		d.captured, d.tokenRefused = "", false
		if d.st.Lease == nil {
			d.waitUntil, d.lastAttempt = time.Time{}, time.Time{}
		} else if d.verified {
			d.stamp = claudecreds.LoginStamp{}
		}
		for _, key := range []string{"not-held", "no-refresh-token", "no-login", "capture-cap"} {
			delete(d.logged, key)
		}
		// The no-account logs are keyed by what and the access token's hash (capture.go noAccount).
		for key := range d.logged {
			if strings.HasPrefix(key, noAccountKey) {
				delete(d.logged, key)
			}
		}
	}
	slog.Info("fleetd: rescanning the config dirs' logins, as a person asked", "config_dirs", len(r.dirs))
}

// WatchRescans reads the machine's rescan every interval until ctx ends, and runs each pending
// one once. capture reads core's setting fleet_capture_logins again. A read that fails is tried
// at the next interval: a failed settings read, rescan or acknowledgement leaves the request
// pending, and only the acknowledgement is sent again once the rescan ran.
func (r *Rotator) WatchRescans(ctx context.Context, core RescanCore, capture func(context.Context) (bool, error),
	interval time.Duration) {
	tick := time.NewTicker(interval)
	defer tick.Stop()
	var (
		ran     int64 // the last seq this run rescanned
		missing bool
		failing bool
	)
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
		st, err := core.RescanState(ctx)
		switch {
		case ctx.Err() != nil:
			return
		case errors.Is(err, registry.ErrRouteMissing):
			if !missing {
				missing = true
				slog.Info("fleetd: core has no rescan route yet (404 with no reason); fleetd asks again at each interval")
			}
			continue
		case err != nil:
			if !failing {
				failing = true
				slog.Warn("fleetd: reading the machine's rescan failed; fleetd asks again at each interval", "err", err)
			}
			continue
		}
		missing, failing = false, false
		if r.o.Commands != nil {
			r.o.Commands(ctx, st.Commands)
		}
		if r.o.RemoteFolders != nil {
			r.o.RemoteFolders(ctx, st.RemoteFolders)
		}
		if r.o.Reopen != nil {
			r.o.Reopen(ctx, st.ReopenSessions, st.RemoteFolders)
		}
		r.hear(ctx, core, st.Login)
		if st.Seq <= st.DoneSeq {
			ran = 0
			continue
		}
		if st.Seq != ran {
			on, err := capture(ctx)
			if err != nil {
				slog.Warn("fleetd: reading core's settings for a rescan failed; fleetd tries the rescan again", "err", err)
				continue
			}
			r.setRescanCapture(on)
			if err := r.Rescan(ctx); err != nil {
				return
			}
			ran = st.Seq
			slog.Info("fleetd: ran the rescan a person asked for", "seq", st.Seq, "capture_logins", on)
		}
		if err := core.RescanRan(ctx, st.Seq); err != nil {
			if ctx.Err() == nil {
				slog.Warn("fleetd: telling core the rescan ran failed; fleetd tells it again", "seq", st.Seq, "err", err)
			}
		} else {
			ran = 0
		}
	}
}
