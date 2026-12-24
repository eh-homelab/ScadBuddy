package rotator

// A person's say over the machine's login (#11537, #11538), which core keeps on the machine's row and
// answers with its rescan poll (rescan.go). A login they chose: fleetd moves each config dir to it by
// the rotation's own path (move), then tells core what came of each (POST
// …/machines/{machine_id}/login-choice). It is one move: a later rate limit rotates the dir as any
// other. The login may be at its usage limit (#11623): the dir then stays on it until a session meets
// that limit. A lock is core's to keep: it answers a locked machine's rotation with no login (LeaseAnswer.Locked),
// or with one of the logins the machine is locked to (#11548), and fleetd only looks again at once when
// the machine is unlocked or that set changed.

import (
	"context"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"slices"
	"time"
)

// choiceRetryFor is how long fleetd tries a choice again that failed for a passing reason, such as a
// core that did not answer or Claude Code's lock on the login, before it reports the dir failed.
const choiceRetryFor = 5 * time.Minute

// What came of a person's choice in one config dir, as core takes it.
const (
	choiceMoved = "moved"
	// choiceAlready: the dir used that login before.
	choiceAlready = "already"
	// choiceNotInPool: the dir's own login is not in the pool, so a move would lose its only copy.
	choiceNotInPool = "not-in-pool"
	// choiceUnusable: the login was disabled or deleted after the person chose it.
	choiceUnusable = "unusable"
	// choiceNoRotate: fleetd runs with --no-rotate, and changes no login.
	choiceNoRotate = "no-rotate"
	choiceFailed   = "failed"
)

// LoginSay is a person's say over the machine's login: its lock, the logins a locked machine still
// rotates among, the number of its last choice, and the login of a choice that fleetd did not run yet.
type LoginSay struct {
	Locked bool     `json:"locked"`
	LockTo []string `json:"lock_to"`
	Seq    int64    `json:"seq"`
	Chosen *string  `json:"chosen"`
}

// ChoiceResult is what came of a choice in one config dir.
type ChoiceResult struct {
	ConfigDir string `json:"config_dir"`
	Result    string `json:"result"`
}

// ChoiceCore is core's route for what fleetd did with a person's choice.
type ChoiceCore interface {
	ChoiceRan(ctx context.Context, seq int64, results []ChoiceResult) error
}

// ChoiceRan tells core what came of the choice seq.
func (c *HTTPCore) ChoiceRan(ctx context.Context, seq int64, results []ChoiceResult) error {
	body := struct {
		Seq     int64          `json:"seq"`
		Results []ChoiceResult `json:"results"`
	}{seq, results}
	return c.Client.Call(ctx, http.MethodPost, "/machines/"+url.PathEscape(c.MachineID)+"/login-choice", body, nil)
}

// choiceRun is one choice as this run of fleetd carries it out.
type choiceRun struct {
	seq   int64
	since time.Time
	// done are the dirs' results so far; a dir that is not in it is tried again.
	done map[string]string
	ran  bool
}

// hear follows a person's say over the machine's login, from one answer of core's rescan poll. It
// runs on the watch's goroutine, and does its work on Run's (onLoop).
func (r *Rotator) hear(ctx context.Context, core RescanCore, say *LoginSay) {
	if say == nil {
		// A core before #11537.
		return
	}
	unlocked, among := r.locked && !say.Locked, len(say.LockTo) > 0 && !slices.Equal(r.lockTo, say.LockTo)
	if unlocked || among {
		if unlocked {
			slog.Info("fleetd: a person unlocked this machine's login: fleetd rotates it again")
		} else {
			slog.Info("fleetd: a person locked this machine to a set of logins: core gives it only those", "logins", say.LockTo)
		}
		r.onLoop(ctx, func(ctx context.Context) {
			for _, d := range r.dirs {
				d.waitUntil, d.lastAttempt = time.Time{}, time.Time{}
			}
			r.Step(ctx, r.rows)
		})
	}
	if say.Locked && len(say.LockTo) == 0 && (!r.locked || len(r.lockTo) > 0) {
		slog.Info("fleetd: a person locked this machine to its login: core gives it no other")
	}
	r.locked, r.lockTo = say.Locked, say.LockTo
	cc, ok := core.(ChoiceCore)
	if say.Chosen == nil || !ok {
		return
	}
	if r.choice == nil || r.choice.seq != say.Seq {
		r.choice = &choiceRun{seq: say.Seq, since: r.now(), done: map[string]string{}}
	}
	c := r.choice
	if !c.ran {
		last := r.now().Sub(c.since) >= choiceRetryFor
		if !r.onLoop(ctx, func(ctx context.Context) { c.ran = r.choose(ctx, c, *say.Chosen) || last }) || !c.ran {
			return
		}
	}
	results := []ChoiceResult{}
	for _, d := range r.dirs {
		if st, err := os.Stat(d.path); err != nil || !st.IsDir() {
			continue
		}
		result := c.done[d.path]
		if result == "" {
			result = choiceFailed
		}
		results = append(results, ChoiceResult{ConfigDir: d.path, Result: result})
	}
	if err := cc.ChoiceRan(ctx, c.seq, results); err != nil {
		if ctx.Err() == nil {
			slog.Warn("fleetd: telling core about a person's login choice failed; fleetd tells it again", "seq", c.seq, "err", err)
		}
		return
	}
	slog.Info("fleetd: ran a person's login choice", "seq", c.seq, "credential", *say.Chosen, "results", results)
}

// onLoop runs f on Run's goroutine and tells whether it ran: false when ctx ended first.
func (r *Rotator) onLoop(ctx context.Context, f func(context.Context)) bool {
	done := make(chan struct{})
	select {
	case r.work <- func(ctx context.Context) { defer close(done); f(ctx) }:
	case <-ctx.Done():
		return false
	}
	select {
	case <-done:
		return true
	case <-ctx.Done():
		return false
	}
}

// choose moves each config dir that has no result yet to the login id, and tells whether every dir
// has one. The rotations it records go out at once.
func (r *Rotator) choose(ctx context.Context, c *choiceRun, id string) bool {
	all := true
	for _, d := range r.dirs {
		if st, err := os.Stat(d.path); err != nil || !st.IsDir() || c.done[d.path] != "" {
			continue
		}
		if result := r.chooseIn(ctx, d, id); result != "" {
			c.done[d.path] = result
		} else {
			all = false
		}
	}
	r.flush(ctx)
	return all
}

// chooseIn moves d to the login id, and answers what came of it, or "" when it may work at the next
// try. A dir with a login of its own is moved only when the pool holds that login (a lease or a
// shared use, or an adoption or a capture that works now), since the move replaces the dir's copy.
func (r *Rotator) chooseIn(ctx context.Context, d *dir, id string) string {
	if r.o.NoRotate {
		return choiceNoRotate
	}
	r.retryPending(ctx, d)
	r.resume(ctx, d)
	if len(d.pending) > 0 {
		return ""
	}
	if d.st.Lease == nil {
		if noLogin(d.path) {
			return r.give(ctx, d, id)
		}
		d.waitUntil, d.lastAttempt = time.Time{}, time.Time{}
		r.adopt(ctx, d)
		if d.st.Lease == nil {
			if d.waitUntil.IsZero() {
				return ""
			}
			return choiceNotInPool
		}
	}
	if d.st.Lease.CredentialID == id {
		return choiceAlready
	}
	if !d.verified {
		return ""
	}
	return r.move(ctx, d, id)
}
