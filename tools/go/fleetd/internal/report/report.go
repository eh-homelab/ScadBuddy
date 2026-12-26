// Package report sends the registry rows that changed since they were last sent, and every
// live row again after the refresh interval, so core's last_seen stays fresh. A row of an
// ended session (#8612) is sent once, and again only when it changes. The sessions that had
// ended before the first Report, thousands after each restart, wait for Backlog, at most
// endedPerScan a scan, so a machine's history reaches core without a burst and holds up no
// news. A row
// core refused with 422, live or ended, is not sent again until it changes. Sent says which
// sessions core took a row of, so the uploads wait for a session's row, and Keep keeps them across
// a restart, so only a session core never took a row of waits for Backlog (#11565).
package report

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"slices"
	"sync"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/discover"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/registry"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/statefile"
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
	// backlog is the sessions that had ended before the first Report and that core has taken no
	// row of in this run, each with its time in changed; nil before that Report. Only Backlog
	// sends them.
	backlog map[string]time.Time
	changed map[string]time.Time // NewestFirst's
	// waiting is the last Report's rows of backlog's sessions, less those Backlog has tried
	// since; left is how many more Backlog may send before the next Report.
	waiting []discover.Row
	left    int
	// failedAt is when an ended session's row last failed: it waits a refresh interval, so
	// one core refuses for good never takes every scan's turn.
	failedAt map[string]time.Time
	// endedPerScan caps the backlog's rows sent in one scan.
	endedPerScan int
	refused      map[string]refusal // by session: a row core refused with 422
	missing      bool               // a route-missing 404 was logged and nothing succeeded since
	// noTmuxPane is set when core refused a row's tmux_pane as an unknown field (a core older
	// than #9413): rows go without it until the machine is sent again at the refresh.
	noTmuxPane bool
	// Address gives the machine's address for each machine PUT, since a laptop's changes; nil sends
	// none.
	Address func(context.Context) string

	logRouteMissing func()
	logRefused      func(session string, reason error)
	// Last is the last Report's counts.
	Last Result

	// acked is each session core took a row of, in this run or in an earlier one (Keep). In a run it
	// only grows: core keeps a session's row when the session leaves the scan.
	ackMu sync.Mutex
	acked map[string]bool
	// keep is Keep's path, "" for none; dirty is whether acked changed since it was written there, at
	// savedAt.
	keep    string
	dirty   bool
	savedAt time.Time
	here    map[string]bool // the last Report's sessions
}

// saveEvery is how often Report writes Keep's file while it changes.
const saveEvery = time.Minute

// kept is Keep's file: the machine whose rows core took, and their sessions.
type kept struct {
	Machine  string   `json:"machine"`
	Sessions []string `json:"sessions"`
}

// Keep takes the sessions that path says core took a row of, and has Report write them there. Their
// rows go out again as after any restart. When core has lost one since, its answer to the first upload
// says so (unknown-session), and the uploads wait for the row. Call it before the first Report.
func (r *Reporter) Keep(path string) {
	r.keep = path
	b, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return
	}
	var was kept
	if err == nil {
		err = json.Unmarshal(b, &was)
	}
	if err != nil {
		slog.Warn("fleetd: reading which sessions core has failed; their files wait until their rows went out again", "err", err)
		return
	}
	if was.Machine != r.machine.ID {
		return
	}
	r.ackMu.Lock()
	defer r.ackMu.Unlock()
	for _, id := range was.Sessions {
		r.acked[id] = true
	}
}

// Save writes Keep's file when it changed, with the last Report's sessions only. Report calls it at
// most every saveEvery; call it once more after the last Report and Backlog, or a restart holds back
// the files of the sessions that core took since.
func (r *Reporter) Save() {
	if r.keep == "" || !r.dirty || r.here == nil {
		return
	}
	r.savedAt = r.now()
	out := kept{Machine: r.machine.ID}
	r.ackMu.Lock()
	for id := range r.acked {
		if r.here[id] {
			out.Sessions = append(out.Sessions, id)
		}
	}
	r.ackMu.Unlock()
	slices.Sort(out.Sessions)
	b, err := json.Marshal(out)
	if err == nil {
		err = statefile.Write(r.keep, b)
	}
	if err != nil {
		slog.Warn("fleetd: writing which sessions core has failed", "err", err)
		return
	}
	r.dirty = false
}

// Sent is whether core took a row of session. It is safe for concurrent use.
func (r *Reporter) Sent(session string) bool {
	r.ackMu.Lock()
	defer r.ackMu.Unlock()
	return r.acked[session]
}

// DefaultEndedPerScan is how many of the backlog's rows go out after one scan at most.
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

// Report sends the machine when due and each row that changed or is due, and leaves the
// backlog's to Backlog. A route-missing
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
	r.waiting, r.left = nil, r.endedPerScan
	if r.backlog == nil {
		r.backlog = map[string]time.Time{}
		for _, row := range rows {
			if !row.Live {
				r.backlog[row.SessionID] = r.changed[row.SessionID]
			}
		}
		r.changed = nil
	}
	live := make(map[string]bool, len(rows))
	var firstErr error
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
			if _, ok := r.backlog[row.SessionID]; ok {
				r.waiting = append(r.waiting, row)
				continue
			}
		}
		err, stop := r.send(ctx, row, now)
		if stop {
			r.waiting = nil // the next Report sends the machine and lists them again
			return err
		}
		if firstErr == nil {
			firstErr = err
		}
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
	for id := range r.backlog {
		if !live[id] {
			delete(r.backlog, id) // news if it comes back
		}
	}
	r.here = live
	if now.Sub(r.savedAt) >= saveEvery {
		r.Save()
	}
	slices.SortStableFunc(r.waiting, func(a, b discover.Row) int {
		return r.backlog[b.SessionID].Compare(r.backlog[a.SessionID])
	})
	return firstErr
}

// NewestFirst has Backlog send the sessions with the latest time first: one that ended while
// fleetd did not run still shows live in core until its row is sent. Call it before the first
// Report.
func (r *Reporter) NewestFirst(changed map[string]time.Time) { r.changed = changed }

// Waiting is whether Backlog has a row to send before the next Report.
func (r *Reporter) Waiting() bool { return len(r.waiting) > 0 && r.left > 0 }

// Backlog sends the rows of sessions that had ended before the first Report and that core has
// taken no row of in this run, one at a time until due says a scan is, and at most endedPerScan
// after one Report. It answers how many core took and how many failed. A row that fails is
// tried again as Report says of an ended one.
func (r *Reporter) Backlog(ctx context.Context, due func() bool) (sent, failed int) {
	before := r.Last
	for r.Waiting() && ctx.Err() == nil && !due() {
		row := r.waiting[0]
		r.waiting = r.waiting[1:]
		r.left--
		if _, stop := r.send(ctx, row, r.now()); stop {
			r.waiting = nil
		}
	}
	return r.Last.Sent - before.Sent, r.Last.Failed - before.Failed
}

// send puts one row and keeps what came of it. stop is whether no other row is to be tried
// before the next Report: core has no registry route, or refused the machine.
func (r *Reporter) send(ctx context.Context, row discover.Row, now time.Time) (err error, stop bool) {
	err = r.putSession(ctx, row)
	if errors.Is(err, registry.ErrUnknownMachine) {
		if merr := r.putMachine(ctx, now); merr != nil {
			return r.failed(merr), true
		}
		err = r.putSession(ctx, row)
	}
	if errors.Is(err, registry.ErrRouteMissing) {
		return r.failed(err), true
	}
	var problem *registry.ProblemError
	if errors.As(err, &problem) && problem.Status == http.StatusUnprocessableEntity {
		r.Last.Failed++
		delete(r.rows, row.SessionID)
		delete(r.backlog, row.SessionID) // sent again only once it changes, which is news
		r.refused[row.SessionID] = refusal{row: row, reason: err}
		r.logRefused(row.SessionID, err)
		return err, false
	}
	if err != nil {
		r.Last.Failed++
		delete(r.rows, row.SessionID)
		if !row.Live {
			r.failedAt[row.SessionID] = now
		}
		slog.Warn("fleetd: sending a session failed", "session", row.SessionID, "err", err)
		return err, false
	}
	r.missing = false
	r.Last.Sent++
	delete(r.failedAt, row.SessionID)
	delete(r.backlog, row.SessionID)
	r.rows[row.SessionID] = sent{row: row, at: now}
	delete(r.refused, row.SessionID)
	r.ackMu.Lock()
	r.dirty = r.dirty || !r.acked[row.SessionID]
	r.acked[row.SessionID] = true
	r.ackMu.Unlock()
	return nil, false
}

// putSession sends row, without its tmux_pane while core does not know the field. A 422 that
// names tmux_pane as an unknown field sends the row again without it, so a core older than
// fleetd holds back no row.
func (r *Reporter) putSession(ctx context.Context, row discover.Row) error {
	if r.noTmuxPane {
		row.TmuxPane = ""
	}
	err := r.reg.PutSession(ctx, r.machine.ID, row)
	if row.TmuxPane == "" || !unknownField(err, "tmux_pane") {
		return err
	}
	r.noTmuxPane = true
	slog.Warn("fleetd: core does not know the tmux_pane field (an older core during a rollout?); rows go without it until the machine is sent again",
		"err", err)
	row.TmuxPane = ""
	return r.reg.PutSession(ctx, r.machine.ID, row)
}

// unknownField is whether err is core's 422 naming field as one it does not take (core's
// crud.ParseBody).
func unknownField(err error, field string) bool {
	var problem *registry.ProblemError
	if !errors.As(err, &problem) || problem.Status != http.StatusUnprocessableEntity {
		return false
	}
	for _, issue := range problem.Issues {
		if len(issue.Loc) == 2 && issue.Loc[0] == "body" && issue.Loc[1] == field &&
			issue.Msg == "Extra inputs are not permitted" {
			return true
		}
	}
	return false
}

// putMachine sends the machine, with no address to a core that does not know the field yet.
func (r *Reporter) putMachine(ctx context.Context, now time.Time) error {
	m := r.machine
	if r.Address != nil {
		m.Address = r.Address(ctx)
	}
	err := r.reg.PutMachine(ctx, m)
	if m.Address != "" && unknownField(err, "address") {
		m.Address = ""
		err = r.reg.PutMachine(ctx, m)
	}
	if err != nil {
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
