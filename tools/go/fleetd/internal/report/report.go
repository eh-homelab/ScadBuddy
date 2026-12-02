// Package report sends the registry rows that changed since they were last sent, and every
// live row again after the refresh interval, so core's last_seen stays fresh. A row of an
// ended session (#8612) is sent once, and again only when it changes, at most endedPerScan
// a scan after the live ones, so a machine's history reaches core without a burst. A row
// core refused with 422, live or ended, is not sent again until it changes. Sent says which
// sessions core took a row of in this run, so the uploads wait for a session's row.
package report

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/registry"
)

// Registry is core's registry routes.
type Registry interface {
	PutMachine(ctx context.Context, m discover.Machine) error
	PutSession(ctx context.Context, machineID string, r discover.Row) error
}

type sent struct {
	row discover.Row
	at  time.Time
}

// refusal is a row core refused with 422, and why. Sending the same row again would only be
// refused again, so it waits until the row changes.
type refusal struct {
	row    discover.Row
	reason error
}

// Result counts one Report's live sessions, its ended sessions (#8612) and its registry
// writes, the machine's and the sessions'.
type Result struct {
	Sessions, Ended, Sent, Failed int
}

// Reporter remembers what core has. It is not safe for concurrent use, but Sent is.
type Reporter struct {
	reg     Registry
	machine discover.Machine
	refresh time.Duration
	now     func() time.Time

	machineAt time.Time // zero: send the machine
	rows      map[string]sent
	// failedAt is when an ended session's row last failed: it waits a refresh interval, so
	// one core refuses for good never takes every scan's turn.
	failedAt map[string]time.Time
	// endedPerScan caps the ended rows sent in one scan.
	endedPerScan int
	refused      map[string]refusal // by session: a row core refused with 422
	missing      bool               // a route-missing 404 was logged and nothing succeeded since
	// noTmuxPane is set when core refused a row's tmux_pane as an unknown field (a core older
	// than #9413): rows go without it until the machine is sent again at the refresh.
	noTmuxPane bool

	logRouteMissing func()
	logRefused      func(session string, reason error)
	// Last is the last Report's counts.
	Last Result

	// acked is each session core took a row of in this run. It only grows: core keeps a
	// session's row when the session leaves the scan.
	ackMu sync.Mutex
	acked map[string]bool
}

// Sent is whether core took a row of session in this run. It is safe for concurrent use.
func (r *Reporter) Sent(session string) bool {
	r.ackMu.Lock()
	defer r.ackMu.Unlock()
	return r.acked[session]
}

// DefaultEndedPerScan is how many ended sessions' rows one scan sends at most.
const DefaultEndedPerScan = 20

// New is a Reporter of machine's rows to reg.
func New(reg Registry, machine discover.Machine, refresh time.Duration) *Reporter {
	return &Reporter{reg: reg, machine: machine, refresh: refresh, now: time.Now, rows: map[string]sent{},
		failedAt: map[string]time.Time{}, endedPerScan: DefaultEndedPerScan, refused: map[string]refusal{},
		acked: map[string]bool{},
		logRouteMissing: func() {
			slog.Warn("fleetd: core answered 404 with no reason, so it has no registry route yet (an older core during a rollout?); trying again at each scan")
		},
		logRefused: func(session string, reason error) {
			slog.Warn("fleetd: core refused a session's row; it is sent again only once the row changes",
				"session", session, "err", reason)
		}}
}

// Report sends the machine when due and each row that changed or is due. A route-missing
// 404 stops the scan: the rows not sent are tried again at the next one, and it is logged
// once until a send succeeds. An unknown-machine 404 registers the machine and sends the row
// once more; a failed registration stops the scan as a failed machine send does, so a machine
// core refuses is never taken as the session's refusal (#8804). A row core refuses with 422 is
// logged once and not sent again until it changes.
// Other failures are logged and the row is tried again at the next scan.
func (r *Reporter) Report(ctx context.Context, rows []discover.Row) error {
	now := r.now()
	r.Last = Result{}
	for _, row := range rows {
		if row.Live {
			r.Last.Sessions++
		} else {
			r.Last.Ended++
		}
	}
	if r.machineAt.IsZero() || now.Sub(r.machineAt) >= r.refresh {
		if err := r.putMachine(ctx, now); err != nil {
			return r.failed(err)
		}
	}
	live := make(map[string]bool, len(rows))
	var firstErr error
	ended := 0
	for _, row := range rows {
		live[row.SessionID] = true
		if f, ok := r.refused[row.SessionID]; ok && f.row == row {
			continue
		}
		s, ok := r.rows[row.SessionID]
		if row.Live {
			if ok && s.row == row && now.Sub(s.at) < r.refresh {
				continue
			}
		} else {
			if ok && s.row == row {
				continue
			}
			if at, failed := r.failedAt[row.SessionID]; failed && now.Sub(at) < r.refresh {
				continue
			}
			if ended >= r.endedPerScan {
				continue
			}
			ended++
		}
		err := r.putSession(ctx, row)
		if errors.Is(err, registry.ErrUnknownMachine) {
			if merr := r.putMachine(ctx, now); merr != nil {
				return r.failed(merr)
			}
			err = r.putSession(ctx, row)
		}
		if errors.Is(err, registry.ErrRouteMissing) {
			return r.failed(err)
		}
		var problem *registry.ProblemError
		if errors.As(err, &problem) && problem.Status == http.StatusUnprocessableEntity {
			r.Last.Failed++
			delete(r.rows, row.SessionID)
			r.refused[row.SessionID] = refusal{row: row, reason: err}
			r.logRefused(row.SessionID, err)
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		if err != nil {
			r.Last.Failed++
			delete(r.rows, row.SessionID)
			if !row.Live {
				r.failedAt[row.SessionID] = now
			}
			slog.Warn("fleetd: sending a session failed", "session", row.SessionID, "err", err)
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		r.missing = false
		r.Last.Sent++
		delete(r.failedAt, row.SessionID)
		r.rows[row.SessionID] = sent{row: row, at: now}
		delete(r.refused, row.SessionID)
		r.ackMu.Lock()
		r.acked[row.SessionID] = true
		r.ackMu.Unlock()
	}
	// A session gone from the scan is forgotten, so it is sent whole if it comes back.
	for id := range r.rows {
		if !live[id] {
			delete(r.rows, id)
		}
	}
	for id := range r.failedAt {
		if !live[id] {
			delete(r.failedAt, id)
		}
	}
	for id := range r.refused {
		if !live[id] {
			delete(r.refused, id)
		}
	}
	return firstErr
}

// putSession sends row, without its tmux_pane while core does not know the field. A 422 that
// names tmux_pane as an unknown field sends the row again without it, so a core older than
// fleetd holds back no row.
func (r *Reporter) putSession(ctx context.Context, row discover.Row) error {
	if r.noTmuxPane {
		row.TmuxPane = ""
	}
	err := r.reg.PutSession(ctx, r.machine.ID, row)
	if row.TmuxPane == "" || !unknownTmuxPane(err) {
		return err
	}
	r.noTmuxPane = true
	slog.Warn("fleetd: core does not know the tmux_pane field (an older core during a rollout?); rows go without it until the machine is sent again",
		"err", err)
	row.TmuxPane = ""
	return r.reg.PutSession(ctx, r.machine.ID, row)
}

// unknownTmuxPane is whether err is core's 422 naming tmux_pane as a field it does not take
// (core's crud.ParseBody).
func unknownTmuxPane(err error) bool {
	var problem *registry.ProblemError
	if !errors.As(err, &problem) || problem.Status != http.StatusUnprocessableEntity {
		return false
	}
	for _, issue := range problem.Issues {
		if len(issue.Loc) == 2 && issue.Loc[0] == "body" && issue.Loc[1] == "tmux_pane" &&
			issue.Msg == "Extra inputs are not permitted" {
			return true
		}
	}
	return false
}

func (r *Reporter) putMachine(ctx context.Context, now time.Time) error {
	if err := r.reg.PutMachine(ctx, r.machine); err != nil {
		r.machineAt = time.Time{}
		return err
	}
	// Core may have been updated since it refused tmux_pane: try the field again.
	r.noTmuxPane = false
	r.missing = false
	r.Last.Sent++
	r.machineAt = now
	return nil
}

func (r *Reporter) failed(err error) error {
	r.Last.Failed++
	if errors.Is(err, registry.ErrRouteMissing) {
		if !r.missing {
			r.missing = true
			r.logRouteMissing()
		}
		return err
	}
	slog.Warn("fleetd: registering the machine failed", "err", err)
	return err
}
